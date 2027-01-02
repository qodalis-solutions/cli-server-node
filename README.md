# Qodalis server for Node.js

The Node.js Qodalis server: Express, plugins, an HTTP and WebSocket API.

[![npm](https://img.shields.io/npm/v/@qodalis/server-node)](https://www.npmjs.com/package/@qodalis/server-node)
[![npm abstractions](https://img.shields.io/npm/v/@qodalis/server-abstractions?label=abstractions)](https://www.npmjs.com/package/@qodalis/server-abstractions)
[![Build & Test](https://github.com/qodalis-solutions/server-node/actions/workflows/build.yml/badge.svg)](https://github.com/qodalis-solutions/server-node/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A **Qodalis server** runs commands and plugins behind your application. Two products by Qodalis Solutions work with it: **Qodalis Console**, the web interface to operate it, and **Qodalis CLI**, the terminal where every server feature is also a command.

- **The server** (Node.js, .NET or Python, the same API on all three) runs inside your application or on its own. Plugins add users and sign-in, jobs, flows (automation with a visual builder), content, reports, messaging, files, databases, Docker, a public API, and your own.
- **Qodalis Console** is the web interface of a server: pages for every plugin, permissions per person and group, 11 languages, light and dark themes.
- **Qodalis CLI** is the terminal: a web terminal you embed in Angular, React, Vue or plain TypeScript, where every server feature is also a command. It also works with no server at all, as a terminal with its own plugins.
- **Where it runs:** on your own machines (on premise, your cloud account, a container next to your app). A hosted service with a private instance per organization is planned and is not available yet.

**This repository is the Node.js server** (`@qodalis/server-node`). You register command processors (classes with a name, parameters and a handler) and mount plugins; the terminal and the Console discover them over REST and run them. Use it as a library inside an existing Express app or run it standalone.

| Part of the ecosystem | Repository |
|---|---|
| Qodalis CLI: the web terminal (engine, Angular/React/Vue wrappers, plugins) | [qodalis-solutions/web-cli](https://github.com/qodalis-solutions/web-cli) |
| Node.js server (this repo) | [qodalis-solutions/server-node](https://github.com/qodalis-solutions/server-node) |
| .NET server (same API) | [qodalis-solutions/server-dotnet](https://github.com/qodalis-solutions/server-dotnet) |
| Python server (same API) | [qodalis-solutions/server-python](https://github.com/qodalis-solutions/server-python) |
| Qodalis Console: the web interface, served by the admin plugin | [qodalis-solutions/qodalis-console](https://github.com/qodalis-solutions/qodalis-console) |
| MCP bridge for Claude Code | [qodalis-solutions/mcp-cli](https://github.com/qodalis-solutions/mcp-cli) |

## Quick start

```bash
npm install @qodalis/server-node
```

```typescript
import { createQdServer, CliCommandProcessor, CliProcessCommand } from '@qodalis/server-node';

class GreetProcessor extends CliCommandProcessor {
    command = 'greet';
    description = 'Says hello';
    acceptsValue = true;

    async handleAsync(command: CliProcessCommand): Promise<string> {
        return `Hello, ${command.value ?? 'World'}!`;
    }
}

const { app, eventSocketManager } = createQdServer({
    allowedOrigins: ['http://localhost:4200'], // the web app hosting the terminal
    configure: (builder) => builder.addProcessor(new GreetProcessor()),
});

const server = app.listen(8047, () => console.log('CLI server on http://localhost:8047'));
eventSocketManager.attach(server); // WebSockets: events, logs, shell

process.on('SIGINT', async () => {
    await eventSocketManager.broadcastDisconnect();
    server.close();
    process.exit(0);
});
```

Point the web terminal at `http://localhost:8047` and type `greet Alice`.

Run the standalone server instead (the built-in `http` command plus the weather module):

```bash
npx -p @qodalis/server-node qodalis-server
```

**Environment variables** (the one table: every `QD_*` variable of the server, its plugins and the demo, with `PORT`):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8047` | Listening port |
| `QD_ALLOWED_ORIGINS` | none | Comma-separated origins allowed for CORS and WebSockets |
| `QD_ALLOWED_HOSTS` | none | Comma-separated host names (`app.example.com`, `*.example.com`, `*` for every name; option `allowedHosts`) a server **without sign-in** answers besides `localhost`, `*.localhost` and IP addresses; any other domain `Host` gets 403 `host_not_allowed` on HTTP and socket upgrades (DNS rebinding makes any page "same origin" with a server it reaches by its own name). The host of an `allowedOrigins` entry counts too. A server with sign-in is not affected; at start an unprotected server logs how it can be reached |
| `QD_SHELL_TOKEN` | none | Enables the remote shell in token mode |
| `QD_INSTANCE_ID` | a UUID made at start | This copy's id (option `instanceId`); in `GET /status` (`instanceId`) and the v2 events `hello`; never in an event |
| `QD_EVENTS_TRANSPORT` | the mounted transport plugin, else `memory` | `memory`, `database` or `rabbitmq` (option `events: { transport }`): `memory` ignores transport plugins, the others fail the start when their plugin is not mounted |
| `QD_EVENT_STATS` | on | `0` turns off the event numbers (option `eventStats: false`): the counters per type and per subscriber and the sampler stop, and the stats routes answer `{ enabled: false }` |
| `QD_DEPLOYMENT_ID` | `default` | This deployment's id (option `deploymentId`; letters, digits, `-` and `_`, at most 32): part of `cache-redis`'s default key prefix and `events-rabbitmq`'s default exchange. **Every deployment that shares a Redis or a broker with another needs its own**; whoever can write to the Redis can change what the server answers from it |
| `QD_CACHE_BACKEND` | the mounted store plugin, else `memory` | `memory`, `redis` or `hybrid` (option `cache: { backend }`): `memory` ignores store plugins; `redis` and `hybrid` fail the start without the `cache-redis` plugin and set its mode |
| `QD_CACHE_MAX_ENTRIES` / `QD_CACHE_MAX_BYTES` | 10,000 / 64 MB | Bounds of the memory store (least recently used out first) |
| `QD_CACHE_DEFAULT_TTL` | 300 | Seconds an entry lives when the caller gives no `ttl` |
| `QD_CACHE_REDIS_URL` | none | Redis url of the `cache-redis` plugin (setting `url`) |
| `QD_DATA_DIR` | `./qd-data` | The server's data directory when `createQdServer` gets no `dataDir`: runtime-installed server plugins, Console plugins, plugin data and settings. Must be writable |
| `QD_APP_VERSION` / `QD_APP_BUILT_AT` | none | The version and the build time (ISO 8601) of the application the server runs in, shown by the health and status routes when the host gives no `app` option |
| `QD_ADMIN_USERNAME` / `QD_ADMIN_PASSWORD` | `admin` / `admin` | Credentials of the standalone admin plugin (without the users plugin); change both |
| `QD_ADMIN_JWT_SECRET` | random per start | Signing secret of the admin plugin's tokens |
| `QD_FLOW_SECRET_<NAME>` | none | The value of the secret `NAME` for flows and jobs (`secrets.NAME`); a flow reads it only as a bare reference in steps that allow secrets |
| `QD_RABBITMQ_URL` | none | Broker url of the `events-rabbitmq` plugin (setting `url`) |
| `QD_EVENTS_SECRET` | none | Signing secret of the `events-rabbitmq` plugin, at least 32 characters (setting `secret`) |
| `QD_IDENTITY_PUBLIC_URL` / `QD_IDENTITY_SECRET` / `QD_IDENTITY_RETURN_ORIGINS` | none | The identity plugin: the server's public address (for provider callbacks), the secret that signs its state, and the origins a sign-in may return to (comma separated) |
| `QD_DOCKER_ENDPOINT` | none | Demo: the Docker endpoint the demo's Docker plugin uses (`unix:///var/run/docker.sock`); also `QD_DOCKER_COMPOSE_ROOTS` (comma separated folders) and `QD_DOCKER_ALLOW_UNPROTECTED` (`true`) |
| `QD_GITHUB_CLIENT_ID` / `QD_GITHUB_CLIENT_SECRET` | none | Demo: a GitHub OAuth app that turns on "Continue with GitHub"; `QD_PUBLIC_URL` is the address GitHub returns to and `QD_IDENTITY_SIGN_UP=true` lets a new person sign up |
| `QD_DEMO_DB` / `QD_DEMO_CONFIG` | a file in the temp folder | Demo: the SQLite file (flows, jobs, events, outbox) and the JSON file of the settings |
| `QD_DEMO_CONSOLE_DIST` | the embedded or sibling build | Demo: a local build of the Console (its `dist` folder, with `index.html`) for the admin plugin (`setConsoleDir`) |
| `QD_DEMO_THEME_STORE` / `QD_DEMO_THEME_STORE_PORT` | off / `18147` | Demo: `1` starts a stand-in Plugin store with four site themes on `127.0.0.1:<port>` and points the server's store address at `http://localhost:<port>`, so the Themes page's Store tab has something to show (`@demo/site-theme-harbor-plus` with scripts, `-quill-lite` without, `-summit-reviewed` with `scriptsReviewed`, `-folio-next` incompatible). The store is plain http, so nothing from it is trusted (a theme with scripts installs sandboxed, even the reviewed one): that is expected, and it lets you try the administrator's trust switch |
| `QD_DEMO_EVENTS` | `memory` | Demo: `database` runs the events over the demo database, `rabbitmq` over RabbitMQ (with `QD_RABBITMQ_URL` and `QD_EVENTS_SECRET`); see [Try the services with the demo](#try-the-services-with-the-demo) |
| `QD_DEMO_EVENTS_DB` | `sqlite` | Demo: `postgres` keeps the database transport's tables in the PostgreSQL database of `QD_DEMO_POSTGRES` |
| `QD_DEMO_POSTGRES` / `QD_DEMO_REDIS_URL` / `QD_DEMO_CHROMIUM` | none | Demo: a PostgreSQL connection string for a second database, a Redis url for the demo's settings, the path of a Chromium for the PDF reports |
| `QD_AI_CONNECTION` / `QD_AI_MODEL` | none | Demo: both set, the demo mounts the assistant (`ai`) and the Ollama, Anthropic and OpenAI provider plugins with this stored connection (kind `ai`) and this model; `QD_DEMO_AI_CONSOLE_DIST` points the assistant's page at a local Console build |
| `QD_AI_SCRIPTED` | none | Demo: `1` mounts the assistant with a scripted model (no network), to try its API by hand; wins over `QD_AI_CONNECTION` |
| `QD_SHELL_ID` | set by the server | Marker in the environment of every remote shell, used to collect processes that escaped it on cleanup; not a setting |

Plugin authors who only need the base types can depend on [`@qodalis/server-abstractions`](packages/abstractions/README.md) (zero dependencies).

## Features

- Command processors with typed parameters, aliases, defaults, sub-commands and modules
- Plain-text or structured output (tables, lists, JSON, key-value) and SSE streaming execution
- Versioned REST API compatible with the .NET and Python servers
- File storage API with pluggable backends (memory, OS, JSON, SQLite, S3)
- Data explorer over SQL, PostgreSQL, MySQL, SQL Server, MongoDB, Redis and Elasticsearch
- Background jobs, the Qodalis Console (admin UI), users, groups, permissions and API tokens as plugins
- Remote PTY shell with explicit access modes, limits and process-tree cleanup
- MCP endpoint that exposes commands, files, data and jobs as tools to AI clients
- Config providers: the server's, its plugins' and the host's settings, viewed and changed from the Console, the `config` command and MCP, validated, audited and kept in memory, a JSON file or a database
- Origin checks, CORS allow-list and trusted-proxy handling

## Writing commands

### Processors and parameters

```typescript
import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand } from '@qodalis/server-node';

class TimeProcessor extends CliCommandProcessor {
    command = 'time';
    description = 'Shows the current server time';
    // Help in the web CLI: everything below is optional
    aliases = ['now'];
    module = 'clock';
    icon = '🕒';
    documentation = 'Prints the server clock, in local time or UTC.\n\nUse --format to pick the layout.';
    examples = [
        { command: 'time', description: 'Local time' },
        { command: 'time --utc --format iso', description: 'UTC as ISO 8601' },
    ];
    parameters = [
        //                               name     description       required type       aliases  default  allowed values
        new CliCommandParameterDescriptor('utc', 'Show UTC time', false, 'boolean'),
        new CliCommandParameterDescriptor('format', 'Output format', false, 'string', ['-f'], 'iso', ['iso', 'locale']),
    ];

    async handleAsync(command: CliProcessCommand): Promise<string> {
        const now = new Date();
        return command.args?.utc ? now.toISOString() : now.toLocaleString();
    }
}
```

Nest processors with `processors = [new AddProcessor(), new MultiplyProcessor()]` to get `math add --a 1 --b 2`. Implement `handleOutputAsync` ([Output v2](#output-v2)) for typed tables, rich text, panels, prompts and live updates; `handleStructuredAsync` (the five v1 blocks) still works.

| Member | Default | Description |
|---|---|---|
| `command`, `description` | required | Name and help text |
| `handleOutputAsync(command, out, signal?)` | none | Writes output v2 to `out`, returns the exit code (nothing = 0); first on every path |
| `handleAsync(command, signal?)` | required (the base class derives it from `handleOutputAsync`) | Execution logic, returns text |
| `handleStructuredAsync(command, signal?)` | none | Returns `{ exitCode, outputs }`; takes precedence over `handleAsync` |
| `parameters` | none | `CliCommandParameterDescriptor[]` (`string`, `number`, `boolean`, ...); `allowedValues` lists the only values a parameter takes (help, Tab completion and a check in the web CLI, `enum` in MCP); `examples` lists example values (help, `examples` in MCP) |
| `aliases` | none | Other names; the server resolves them (and their permissions) like the command |
| `examples` | none | `{ command, description? }[]` shown by `help <command>` in the web CLI |
| `documentation` | none | Longer help text for `help <command>` (paragraphs separated by a blank line) |
| `module`, `icon` | `server:<name>`, 🖥 | The group and emoji the web CLI's `help` lists the command under |
| `processors` | none | Sub-commands |
| `allowUnlistedCommands` | none | Accept sub-commands not listed in `processors` |
| `valueRequired` / `acceptsValue` | none | Positional value is required / optional (MCP exposes it as `value`) |
| `requiredPermissions` | none | Enforced server-side when the users plugin is mounted |
| `version`, `author` | `'1.0.0'`, library author | Metadata |

### Output v2

`handleOutputAsync(command, out, signal)` writes blocks to an `ICliOutput`: typed tables (cells formatted by the
client: statuses with a colored dot, sizes, durations, relative dates, booleans), rich text, headings, panels, trees,
code, diffs, charts, callouts, links and follow-up actions, progress that updates in place, and prompts. The same
code serves every client: `out` sends each block as it is written on `/execute/stream`, collects on `/execute` and
MCP, and downgrades to the five v1 blocks (text, table, list, json, key-value) for a client that asked for nothing
newer, so older web CLIs and MCP see plain text and tables. The base class derives `handleAsync` from it.

```typescript
import { CliCommandProcessor, CliCommandParameterDescriptor, CliProcessCommand, ICliOutput, col, span } from '@qodalis/server-node';

class BackupsProcessor extends CliCommandProcessor {
    command = 'backups';
    description = 'Lists the backups; --prune deletes the failed ones';
    parameters = [new CliCommandParameterDescriptor('prune', 'Delete the failed backups', false, 'boolean')];

    async handleOutputAsync(command: CliProcessCommand, out: ICliOutput): Promise<number> {
        const backups = await store.list(); // [{ name, state, size, took, lastRun, tags }]
        const failed = backups.filter((b) => b.state === 'failed');
        out.heading('Backups', { icon: 'db' });
        out.rich([span(String(failed.length), { bold: true }), span(' failed', { tone: 'error' })]);
        out.table(backups, [
            col.text('Name'),                                        // key: name
            col.status('State', { ok: 'success', failed: 'error' }), // key: state
            col.bytes('Size'),                                       // bytes: 1.5 MB
            col.duration('Took'),                                    // milliseconds: 1.5 s
            col.datetime('Last run'),                                // key: lastRun, ISO 8601
            col.tags('Tags'),
        ], { rowCommand: (b) => `backups show ${b.name}` });
        if (command.args?.prune && failed.length) {
            // Asks in an interactive terminal; --yes answers it; elsewhere (MCP, scripts) it fails with a hint
            if (!(await out.confirm(`Delete ${failed.length} failed backup(s)?`))) return 0;
            const progress = out.progress('Deleting', { total: failed.length });
            for (const [i, b] of failed.entries()) {
                await store.remove(b.name);
                progress.update(i + 1);
            }
            progress.done(`Deleted ${failed.length} backup(s)`);
        }
        out.actions([{ label: 'Run now', command: 'backups run' }]);
        return 0;
    }
}
```

- **Blocks**: `text(value, style?)`, `success`/`error`/`info`/`warning`, `rich(spans)`, `heading(text, { level, icon })`,
  `table(rows, columns, { page, total, hasMore, rowCommand, interactive, id })` (rows as objects read by column key,
  or arrays), `list`, `json`, `keyValue(entries)` (a value may be `{ value, type, tones }`), `panel(title, build, { tone })`,
  `badges`, `tree`, `code(value, { language, title })`, `diff`, `sparkline(values, { title, unit })`, `bar(items, ...)`,
  `callout(tone, value, { title })`, `link(url, text?)`, `actions(items)`, `emit(block)` for a raw block.
- **Columns**: `col.text|status|number|bytes|duration|datetime|bool|link|code|tags(title, key?)`; without a key, the
  title in camelCase (`'Last run'` -> `lastRun`). Raw values: bytes as a number of bytes, durations in milliseconds,
  dates as ISO 8601 strings. `formatCell(type, value)` gives the plain text a v1 client sees.
- **Live updates**: a block written again with the same `id` (`update(id, block)`, a progress handle) replaces the
  earlier one; `/execute` keeps the last version, a v1 client the first (a progress only once it is done).
- **Prompts**: `confirm(message, { default, flag })` (flag `yes` by default: `--yes` answers it), `select`,
  `multiSelect`, `input`, `password`. Only an interactive `/execute/stream` asks (`event: prompt`, answered on
  `POST /execute/stream/answer`; the server option `promptTimeoutSeconds`, default 300, cancels it). Elsewhere a prompt
  takes its default, or throws `CliPromptUnavailableError`, which ends the command with exit code 1 and
  `This command needs an answer (<message>). Run it in an interactive terminal, or pass --<flag>`. Prompts live in the
  process: behind a load balancer, use sticky sessions.
- `out.version` (1 or 2) and `out.interactive` say what the client asked for. Keep `--json` output as plain `out.text`.

`demo output` (in `demo/`) writes one of every block; `demo/output-v2.expected.jsonl` and `output-v1.expected.jsonl`
are its streams for a v2 and a v1 client, the same on the Python and .NET servers.

### Command input

| Property | Description |
|---|---|
| `command` | Command name |
| `value` | Positional text as typed (quotes included) |
| `positionals` | Positional arguments split like a shell (sent by newer clients) |
| `args` | Named parameters (`--format "HH:mm"`) |
| `chainCommands` | Sub-command chain (`["add"]` in `math add`) |
| `rawCommand` | Original input |
| `data` | Arbitrary payload from the client |

Read positional input with `getPositionals(command)` or `getPositionalText(command)`; both fall back to splitting `value` with `splitShellWords`, so quotes never leak into what a processor reads.

### Modules

```typescript
import { CliModule, ICliCommandProcessor } from '@qodalis/server-node';

export class WeatherModule extends CliModule {
    name = 'weather';
    version = '1.0.0';
    description = 'Weather commands';
    processors: ICliCommandProcessor[] = [new WeatherProcessor()];
}

createQdServer({ configure: (builder) => builder.addModule(new WeatherModule()) });
```

`plugins/weather/` is a complete reference module (`weather`, `weather current`, `weather forecast`).

### Paging

Commands that can return many rows page them: declare `QdPaging.parameters()` (`--skip`, default 0, and `--take`, default 50, at most 500), read the request with `QdPaging.from(command)` and write the rows with `writePagedTable`. The web CLI shows which rows these are under the table with the command for the next ones.

```typescript
import { CliCommandProcessor, QdPaging, CliProcessCommand, CliResponseBuilder, CliServerResponse } from '@qodalis/server-node';

class OrdersProcessor extends CliCommandProcessor {
    command = 'orders';
    description = 'Lists orders';
    parameters = [...QdPaging.parameters()];

    async handleAsync(): Promise<string> {
        return '';
    }

    async handleStructuredAsync(command: CliProcessCommand): Promise<CliServerResponse> {
        const page = QdPaging.from(command);
        const { rows, total } = await db.orders.find({ skip: page.skip, take: page.take });
        const builder = new CliResponseBuilder();
        builder.writePagedTable(['Id', 'Customer'], rows.map((o) => [o.id, o.customer]), page, { total });
        return builder.build();
    }
}
```

The table output carries the page: `{ "type": "table", "headers": [...], "rows": [...], "page": { "skip": 50, "take": 50, "total": 120, "hasMore": true } }`. Without a `total`, pass `hasMore` (query one row more than `take` to find out). Tables from commands that do not page are cut at the `maxTableRows` option (default 200) and marked `"truncated": true`, in `/execute`, `/execute/stream` and MCP results; paged tables are never cut.

## Configuration

`createQdServer(options)`:

| Option | Default | Description |
|---|---|---|
| `basePath` | `'/api/qd'` | Extra mount point for the CLI routes; also sets the MCP path (`{basePath}/mcp`) |
| `allowedOrigins` | none | CORS and WebSocket `Origin` allow-list (`http://host:*` matches any port) |
| `cors` | from `allowedOrigins` | `true` (any origin), `false`, or a `cors` options object |
| `trustProxy` | `false` | Number of trusted reverse-proxy hops for `X-Forwarded-*` (`true` = 1) |
| `enableShell` | `false` | Accept remote shell sessions (see [Remote shell](#remote-shell)) |
| `shell` | none | Shell access mode, limits, timeouts, `cwd`, `env` |
| `auth` | none | Auth provider protecting the whole server (for example `usersPlugin.serverAuth`) |
| `mcp` | off | `true` or `{ tools, exclude, token, instructions, readOnly, enabled }` (see [MCP](#mcp-endpoint)) |
| `config` | in memory | `{ store, environment, command }`: the store of writable settings, the environment variables the `host` provider lists (an allowlist: `QD_*`, NODE_ENV, PORT, HOST, TZ, LANG; `allow` adds names), the `config` command (default on); see [Config providers](#config-providers) |
| `qdRoutes` | `true` | `false` serves none of the CLI's routes and sockets (`/api/qd/*`, `/api/v1/qd/*`, `/api/cli/*`, `basePath`, MCP, `/ws/*`): for a service that only hosts its own routes (see the users plugin's [guard-only mode](plugins/users/README.md#guard-only-mode)). `mountPlugin` then mounts only plugins with `qdRoutes: false` and logs `[qd] CLI routes are turned off; <prefix> is not mounted` for the others (the Qodalis Console is not served either); a guard-only users plugin is accepted only there (`guard-only needs qdRoutes: false`); the catalog, events and installed plugins stay |
| `maxTableRows` | `200` | Most rows an unpaged table returns; larger tables are cut and marked `truncated` (0 = no limit, see [Paging](#paging)) |
| `configure` | none | `(builder) => ...` to register processors, modules, storage and data sources |

`configure` receives a `QdBuilder`: `addProcessor`, `addModule`, `setFileStorageProvider`, `addFileSystem`, `addDataExplorerProvider`, `addMcpToolProvider`, `addPermissions`, `addConfigProvider`, `setConfigStore`, `setConfigAuditStore` (all chainable; see [Permission catalog and host tokens](#permission-catalog-and-host-tokens)). `builder.permissions` is the server's permission catalog.

`createQdServer` returns:

| Field | Description |
|---|---|
| `app` | The Express app |
| `registry`, `builder`, `executor` | Processor registry, registration builder, command executor |
| `eventSocketManager` | `attach(server)` for the WebSockets, `broadcastMessage`, `broadcastDisconnect` |
| `eventBus` | The server's event bus: `publish(type, data, audience)`, `subscribe(pattern, handler)` (see [Server events](#server-events)) |
| `logSocketManager` | Server log stream socket |
| `mountPlugin(plugin)` | Mounts a plugin's routes (its `selfServiceRoutes` stay callable by an account without the users plugin's `serverAccessPermission`: `"METHOD /path"` or `"METHOD /prefix/*"` under the plugin's own prefix, else `invalid self-service route: <entry>`; a host does the same with `builder.addSelfServiceRoute(method, path)`) (its `publicRoutes` stay public on a protected server: `"METHOD /path"`, or for a plugin with `qdRoutes: false` also `"GET /prefix/*"` for every GET/HEAD under a prefix, and a CLI-route plugin the same `"GET /prefix/*"` for a prefix under one of its `assetRoutes` (the content plugin's public API): every method passes without sign-in, with sign-in optional (a valid session or token sets the caller). A prefix in the CLI's own routes (`/api/v1/qd`, `/api/qd/fs`, `/api/qd/data-explorer`, MCP, `/ws`, ...) or equal to, under or over another plugin's mount is refused (`invalid public route`). A host-route plugin may declare only paths under its own prefix, never a bare `/*` or a non-GET prefix (`invalid public route: <entry>` at mount); its public requests are answered by that plugin alone, never by a host or CLI route; on a protected server they are answered inside the auth gate, before middleware added to the app after `createQdServer`) (and its UI at `consolePrefix`, Console pages, MCP providers, server auth; its `prefix` and `consolePrefix` then count as CLI routes, where host tokens are refused, unless the plugin serves host routes (`qdRoutes: false`: public-api, docs, portal) |
| `setAuth(auth)` | Installs or removes the server auth provider |
| `mcp` | `{ enabled, path, addProvider(provider) }` |
| `config` | The configuration service (`builder.config`): `list`, `get`, `update` and `ready()` (see [Config providers](#config-providers)) |

Same-origin requests (such as the Qodalis Console at `/qd/admin`) always pass the Origin, CORS and CSRF checks. With `trustProxy` set to n hops, the client IP is the `X-Forwarded-For` entry at index `len - n`; set it to the exact number of proxies you run, otherwise clients can spoof their address.

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/qd/versions` | Supported API versions and the preferred one |
| GET | `/api/v1/qd/version` | Server version |
| GET | `/api/v1/qd/capabilities` | OS, shell availability (`shell`, `shellAuth`), streaming, version, `outputVersion: 2`, `prompts: true`, and `jobs: { filters: ["search", "status", "tag", "group"] }` once the jobs plugin is mounted |
| GET | `/api/v1/qd/commands` | Registered processors |
| GET | `/api/v1/qd/commands/stats` | Command usage since start: executions, failures, average duration, last run and failure per root command (`known: false` for unknown commands), most used first |
| POST | `/api/v1/qd/execute` | Execute a command (`outputVersion: 2` in the body for output v2 blocks) |
| POST | `/api/v1/qd/execute/stream` | Execute with Server-Sent Events output (`output`, `prompt`, `done`, `error`); `interactive: true` lets the command ask |
| POST | `/api/v1/qd/execute/stream/answer` | `{ streamId, id, value }` or `{ streamId, id, cancelled: true }`: answers a prompt (204; 404 for an unknown or finished stream or prompt, or another user's) |
| GET | `/api/v1/qd/status/live` | 200 `{ status: "ok" }` while the process serves; no sign-in, nothing revealed (liveness probe) |
| GET | `/api/v1/qd/status/ready` | 200 `{ status: "ok" }` once the events transport, the cache and every mounted plugin's `ready` are started; 503 with no body otherwise (readiness probe; no sign-in) |
| GET | `/api/v1/qd/status/services` | The health list (`admin:access`): what the server depends on outside the process, see [The health list](#the-health-list) |
| GET | `/api/v1/qd/status/copies` | The copies of this server and what each runs (`admin:access`), see [Copies](#copies-heartbeats-and-problems) |
| GET | `/api/qd/fs/ls`, `cat`, `stat`, `download` | File storage (when a provider is configured) |
| POST | `/api/qd/fs/upload`, `mkdir` | Upload (multipart) / create directory |
| DELETE | `/api/qd/fs/rm` | Delete file or directory |
| GET | `/api/qd/data-explorer/sources`, `schema`, `objects`, `objects/describe`, `relations`, `access` | Data sources, their schema and objects, the relations between objects, the connection's rights (when sources are registered) |
| POST | `/api/qd/data-explorer/execute`, `explain`, `cancel`, `export`, `objects/browse`, `objects/count` | Run, plan, cancel and export a query; page through and count an object |
| GET/POST/PUT/DELETE | `/api/qd/data-explorer/saved-queries[/{id}]` | Saved queries (when the server keeps them) |
| POST | `/api/qd/mcp` | MCP endpoint (when `mcp` is enabled) |
| GET, PATCH | `/api/v1/qd/config[/{provider}[/{section}]]` | Config providers (admin plugin, see [Config providers](#config-providers)) |
| WS | `/ws/v1/qd/events` | Server-push events ([Server events](#server-events)) |
| WS | `/ws/v1/qd/logs` | Server log stream |
| WS | `/ws/v1/qd/shell` | Interactive PTY shell (when `enableShell` is on) |
| WS | `/ws/v1/qd/docker/exec` | Interactive exec session in a container (docker plugin; `docker:exec`; refusals are an error message then close 1000) |

Every WebSocket is also served without the version (`/ws/qd/events`, ...). Plugins add their own routes: users (`/api/v1/qd/sessions`, `/users`, `/groups`, `/tokens`, `/permissions`, ...), audit (`/api/v1/qd/audit`), jobs, weather (`/api/v1/qd/weather`), docker (`/api/v1/qd/docker`, [plugin README](plugins/docker/README.md#rest-api-apiv1qddocker)) and admin; see their READMEs.

## Plugins

| Package | Description |
|---|---|
| [`@qodalis/server-plugin-users`](plugins/users/README.md) | Users, groups, permissions, sessions, API tokens; protects the whole server and adds the audit plugin |
| [`@qodalis/server-plugin-users-postgres`](plugins/users-postgres/README.md) | PostgreSQL stores for the users plugin (users, groups, passwords, sessions, API tokens, audit, identity links), with versioned migrations |
| [`@qodalis/server-plugin-identity`](plugins/identity/README.md) | Sign in with external providers on top of the users plugin: sign-in, sign-up and linked accounts, a provider contract (each provider is its own plugin) |
| [`@qodalis/server-plugin-identity-github`](plugins/identity-github/README.md) | "Continue with GitHub" for the identity plugin: OAuth with PKCE, optional organization allow-list |
| [`@qodalis/server-plugin-config-redis`](plugins/config-redis/README.md) | `QdRedisConfigStore`: a [config provider](#config-providers)'s settings in Redis, one hash per section, versioned writes checked atomically |
| [`@qodalis/server-plugin-databases`](plugins/databases/README.md) | The server's relational databases (PostgreSQL, MySQL, SQL Server, SQLite): size, load and largest tables, and versioned migrations applied under a lock, run and tracked from the Console, the terminal (`databases`), MCP and the API |
| [`@qodalis/server-plugin-messaging`](plugins/messaging/README.md) | Send email, SMS, push and chat through provider plugins: queued, retried delivery with failover, templates, a delivery log, suppressions, webhooks and rate limits, run from the Console, the terminal (`messaging`), MCP and the API; providers: [`-smtp`](plugins/messaging-smtp/README.md), [`-resend`](plugins/messaging-resend/README.md), [`-fcm`](plugins/messaging-fcm/README.md), [`-telegram`](plugins/messaging-telegram/README.md) |
| [`@qodalis/server-plugin-flows`](plugins/flows/README.md) | Flows: automations of a trigger (manual, event, schedule, webhook) and steps (commands, HTTP calls, events, notifications, waits, branches, loops, subflows, tasks for people), kept as drafts and published versions, run durably with retries and history; HTTP API at `/api/v1/qd/flows` and the Console's Flows page. Steps: `set`, `if`, `switch`, `wait`, `command`, `http`, `publish_event`, `notify`, `end`, `fail`, `task`, `log`, `check`, `loop`, `wait_for_event`, `run_flow`, plus those other plugins share as `flows.steps:<pluginId>` (`messaging.send`, `jobs.trigger`) and the host's `addStep` |
| [`@qodalis/server-plugin-tasks`](plugins/tasks/README.md) | Tasks: projects with boards, workflow statuses, labels, members and roles, tasks with refs (`RB-42`), subtasks, comments and mentions, activity, watchers, and a My work list other plugins add kinds to; HTTP API at `/api/v1/qd/tasks`; permissions `tasks:use` and `tasks:admin`; needs the users and databases plugins |
| [`@qodalis/server-plugin-content`](plugins/content/README.md) | Articles and news links, categories, tags, feed importers (RSS, Atom), comments with moderation and a public read API (JSON, feeds, sitemap), run from the Console, the terminal (`content`), MCP and the API |
| [`@qodalis/server-plugin-audit`](plugins/audit/README.md) | The audit log: its entries, in-memory store and `GET/DELETE /api/v1/qd/audit` |
| [`@qodalis/server-plugin-admin`](plugins/admin/README.md) | Qodalis Console at `/qd/admin` (status, configuration through the [config providers](#config-providers), logs: the history comes from the `logs.store` plugin service when a plugin provides one, else from the in-memory buffer) and the `admin` command |
| [`@qodalis/server-plugin-public-api`](plugins/public-api/README.md) | Your public REST API: a host-token guard with per-account daily and per-minute quotas, usage per token, your OpenAPI document and Swagger UI at `/qd/api` |
| [`@qodalis/server-plugin-docs`](plugins/docs/README.md) | Markdown guides from folders or code (front matter, variables), served as JSON at `/qd/docs` and read with `docs` |
| [`@qodalis/server-plugin-portal`](plugins/portal/README.md) | The documentation portal (guides and API reference with code samples) at `/qd/portal` |
| [`@qodalis/server-plugin-jobs`](plugins/jobs/README.md) | Cron and interval background jobs with history and REST management; `maxConcurrentRuns` per job and an overlap policy, never a job started twice; jobs defined at runtime (command, HTTP, flow, plugin step; Console, API, terminal, MCP, YAML and `*.job.yaml` files, versions, `/api/v1/qd/jobs/definitions`) |
| [`@qodalis/server-plugin-logs-seq`](plugins/logs-seq/README.md) | The server's logs shipped to [Seq](https://datalust.co/seq) (console capture, batched, retried, redacted) and the Console's Logs page and `admin logs` reading their history from there (`logs.store`): persistent, shared by several services |
| [`@qodalis/server-plugin-filesystem`](plugins/filesystem/README.md) | File storage abstraction with in-memory and OS providers |
| [`-filesystem-json`](plugins/filesystem-json/README.md), [`-filesystem-sqlite`](plugins/filesystem-sqlite/README.md), [`-filesystem-s3`](plugins/filesystem-s3/README.md) | JSON file, SQLite and Amazon S3 storage providers |
| [`@qodalis/server-plugin-data-explorer`](plugins/data-explorer/README.md) | Data explorer core |
| [`-data-explorer-sql`](plugins/data-explorer-sql/README.md), [`-postgres`](plugins/data-explorer-postgres/README.md), [`-mysql`](plugins/data-explorer-mysql/README.md), [`-mssql`](plugins/data-explorer-mssql/README.md), [`-mongo`](plugins/data-explorer-mongo/README.md), [`-redis`](plugins/data-explorer-redis/README.md), [`-elasticsearch`](plugins/data-explorer-elasticsearch/README.md) | Data explorer providers |
| [`@qodalis/server-plugin-aws`](plugins/aws/README.md) | AWS commands: S3, EC2, Lambda, CloudWatch, SNS, SQS, IAM, DynamoDB, ECS |
| [`@qodalis/server-plugin-docker`](plugins/docker/README.md) | Docker containers, images, compose stacks (create, update and deploy them with the `docker compose` CLI), volumes and networks of one or more hosts through the Docker Engine API: a Console page, the terminal (`docker`), MCP, a REST API and an interactive exec WebSocket; opt-in, hide / protect / read-only rules, audit |
| [`@qodalis/server-plugin-weather`](plugins/weather/README.md) | Example plugin: weather commands, a REST API (`/api/v1/qd/weather`) and a Console page |

Builder-based plugins are mounted with `mountPlugin`:

```typescript
import { QdUsersBuilder } from '@qodalis/server-plugin-users';
import { QdJobsBuilder } from '@qodalis/server-plugin-jobs';

const { app, mountPlugin } = createQdServer({ /* ... */ });

// mountPlugin hands each plugin the server's event bus
mountPlugin(new QdJobsBuilder().addJob(new HealthCheckJob(), { name: 'health', interval: '30s' }).build());
mountPlugin(new QdUsersBuilder().setDefaultAdminPassword(process.env.ADMIN_PASSWORD!).build());
```

`build()` also takes the bus (`build(eventBus)`) or, as before, a function broadcasting raw messages
(`build((msg) => eventSocketManager.broadcastMessage(msg))`). A plugin given a function keeps it; one given nothing
receives the server's bus when mounted.

## Server plugins installed at runtime

A server plugin can be installed while the server runs, from the Qodalis Console's Plugin store tab or `admin plugins
install <name>` ([admin plugin](plugins/admin/README.md#server-plugins-from-the-plugin-store)): the server unpacks
its verified package into `<dataDir>/server-plugins` with only the dependencies the plugin store pins (each checked
against its sha512) or the host trusts (`trustedDependencies`), sharing every package it already has, and loads it at
the next start. No host code changes, no install scripts.

```ts
const server = createQdServer({
    dataDir: './qd-data',      // default: QD_DATA_DIR, else ./qd-data, from the working directory
    serverPlugins: {},           // default; { dir } keeps them elsewhere, false loads none
});
// ... the host's own mountPlugin calls ...
await server.serverPlugins.ready(); // the runtime plugins are loaded after the host's mounts; await before listening
```

The runtime plugins load on the next turn of the event loop after `createQdServer`, so the host's mounts must be
synchronous. A host that awaits anything between `createQdServer` and its last `mountPlugin` (its stores' start-up, for
example) sets `serverPlugins: { autoLoad: false }` and calls `await server.serverPlugins.ready()` after its mounts and
before listening: the installed plugins then load only there, and see the services the host's mounts publish (a
databases plugin mounted with `mountPlugin(new QdDatabasesBuilder()...build())` shares the `databases` service, so an
installed reports plugin can keep its tables in that database). Until that call, requests wait like they do while the
plugins load.

The data directory holds everything the server writes at runtime: `server-plugins/`, the admin plugin's
`console-plugins/`, `plugin-data/<id>/` and `plugin-settings.json`, so it must be writable. In a container that runs
as a non-root user, point it at a volume (`dataDir`, or the `QD_DATA_DIR` environment variable when the host sets
none). When the admin plugin store is on and a plugins folder cannot be created or written, the server logs one startup
WARNING naming it, and installing, updating or removing a plugin answers 500 with `{ "error": "cannot write the plugins
folder <folder>: permission denied (EACCES). Set dataDir (or QD_DATA_DIR) to a writable folder" }` (the `admin
console|plugins install` commands print the same).

At startup the server reads `<dataDir>/server-plugins/installed.json` and, for each plugin, requires its package's
entry from `<dataDir>/server-plugins/node_modules` and calls `createPlugin(context)`. A plugin that fails (missing
package, wrong version, no entry, an exception) is logged and its error kept in `installed.json` (`error`, cleared once
it loads); startup goes on. A plugin whose required settings have no value is `needs-configuration` (below). A package
the host already installed in code is skipped. Loaded packages are listed by
`GET /api/v1/qd/plugins/installed` with `source: "marketplace"`; their routes are reachable even after a catch-all
the host added; a filesystem storage or data explorer source they set is wired then.

**Shared packages.** `require('@qodalis/server-abstractions')`, `@qodalis/server-node` and
`@qodalis/server-plugin-*` from a plugin's files resolve to the server's own copy when it has one (npm still
installs the plugin's dependencies next to it, unused for these), so classes, symbols and the event bus are the
server's. Any other package a plugin requires and did not bring (the plugin store install shares the server's copy and
never installs it) resolves to the server's too. Every server package shares one version: a plugin's range on the core or the abstractions is its server
range.

### Making a plugin installable

Declare a `qodalis` block in `package.json` and export `createPlugin` from a CommonJS entry:

```json
{
  "name": "@acme/server-plugin-tickets",
  "version": "1.2.0",
  "peerDependencies": { "@qodalis/server-abstractions": "^3.0.0" },
  "qodalis": {
    "kind": "server",
    "plugin": "tickets",
    "entry": "./dist/plugin.js",
    "title": "Tickets",
    "icon": "🎫",
    "platforms": { "python": "acme-server-plugin-tickets", "dotnet": "Acme.Server.Plugin.Tickets" }
  }
}
```

```ts
// src/plugin.ts -> dist/plugin.js
import type { QdPluginContext, QdPluginEntryResult } from '@qodalis/server-abstractions';
import { QdTicketsBuilder } from './builder';

// For builder.addPlugin (the marketplace's record says it for an installed copy) and when it loads (default 50)
export const plugin = { id: 'tickets', package: '@acme/server-plugin-tickets', title: 'Tickets' };
export const order = 50; // QD_PLUGIN_LOAD_ORDER.DEFAULT

export async function createPlugin(context: QdPluginContext): Promise<QdPluginEntryResult> {
    // Its settings: a config provider with defaults (the Console's Config page, config set tickets.settings.<key>)
    const settings = await context.settings({
        title: 'Tickets',
        settings: [
            { key: 'project', type: 'string', default: 'SUP', requiresRestart: true },
            { key: 'apiToken', type: 'secret', required: true, requiresRestart: true },
        ],
    });
    // A required setting without a value: needs-configuration, nothing registered until it is saved and the server restarts
    const missing = settings.missingRequired();
    if (missing.length) return context.needsConfiguration(missing);
    return new QdTicketsBuilder({ project: String(settings.value('settings', 'project')) }).build(context.eventBus);
}
```

- **The entry** (`qodalis.entry`): relative to the package, inside it, a `.js` or `.cjs` CommonJS file.
- **`createPlugin(context)`** returns a plugin result (anything with `prefix` and `router`: mounted like
  `mountPlugin`), a module (`name` and `processors`: `addModule`), nothing (it registered everything on
  `context.builder`), or a promise of one of them.
- **`QdPluginContext`** (`@qodalis/server-abstractions`): `pluginId`, `packageName`, `version`, `builder`
  (`addProcessor`, `addModule`, `addConfigProvider`, `addConsoleExtension`, `setFileStorageProvider`,
  `addDataExplorerProvider`, `installedPlugins`, ...), `config` (the server's config service), `logger` (prefixed),
  `dataDir` (`<dataDir>/plugin-data/<id>`, created, kept across updates), `serverDataDir`, `eventBus`, `restart`, and
  `settings(options)`: registers a `QdStoredConfigProvider` (id: the plugin's id unless `id` is given; one section
  `settings`, or `sections`) and resolves once its stored values are loaded. Read values with `provider.value(section,
  key)`, at start or on every use; `secret` settings are kept server-side and never returned.
- **The rest of the context**: `source` (`marketplace` or `code`), `options` (the host's code options:
  `builder.addPlugin(entry, options)`; empty from the plugin store), `services` (what plugins share: `users`,
  `users.stores`, `databases`, `public-api`, `portal.section.docs|api`, `data-explorer.policy`) and
  `needsConfiguration(missing)`.
- **Required settings** (`required: true`): without a value the entry returns `context.needsConfiguration(missing)`
  (`settings.missingRequired()` lists them as `<section>.<key>`): the plugin registers nothing, startup goes on, and its
  state is `needs-configuration` with `missing` in `serverPlugins.states()`, `installed.json`, the admin plugin's
  `GET /server/marketplace/installed` and the installed plugins (`GET /api/v1/qd/plugins/installed`). It runs once
  they are saved (Config page, `config set`) and the server restarts.
- **`qodalis.config`**: the settings the entry asks for, for the plugin store before install (same schema as a
  Console plugin's `config`, plus `secret`, `required`, `requiresRestart`, `sensitive`; `needsConfiguration: true`
  when a required setting has no default: "Needs configuration after install"). Generate it with
  `qdPluginConfigManifest(settings)`; the official plugins export `settings` and `npm run sync:plugin-config` writes it.
- **Code only**: a package that cannot run without the host's code declares `"autoInstall": false` and an
  `autoInstallReason`: listed, never installed at runtime; the Console shows "needs setup in code". Of the official
  plugins only `admin` (it hosts the Console and the plugin store).

### Load order

Code-added and installed plugins load together, sorted by the entry's `order` (or `qodalis.order`; code first on a
tie). `QD_PLUGIN_LOAD_ORDER` (the same values on the Python and .NET servers):

| Order | | Official plugins |
|---|---|---|
| `AUTH` 10 | the sign-in; requests wait until these are loaded, so the first one is protected | users (users-postgres at 5: its stores, before it) |
| `CONFIG_STORE` 20 | config stores: `builder.replaceConfigStore(store)` moves the providers already on the default store (the AUTH plugins' settings wait for it) | config-redis |
| `CORE` 30 | what others build on | databases, data-explorer (its rules for the sources) |
| `DEFAULT` 50 | everything else | weather, docker, aws, docs, jobs, audit, filesystem*, public-api, logs-seq |
| 60 | after docs and public-api | portal |
| 72, 73 | after users; the provider plugins after identity | identity (72), identity-github (73) |
| `SOURCE` 70 | data explorer sources | data-explorer-* |

A plugin's declared dependencies (below) come first: a plugin required by another loads before it, and a plugin
takes the lowest order of the plugins that require it (its *effective order*, which the `AUTH` and `CONFIG_STORE`
thresholds use). Without declarations the order is exactly the one above.

### Plugin capabilities

A plugin that does more than answer its own routes says so with `capabilities`, a closed list (`QD_PLUGIN_CAPABILITIES` in `@qodalis/server-abstractions`), in the `qodalis` block of `package.json` and/or the entry's `plugin` (a field there wins). An unknown value is ignored. The administrator sees them before installing (`GET /plan` answers `plugin.capabilities`), on the plugin's row (`GET /installed`, the install answer, `installed.json`) and in the loader's states.

| capability | meaning shown to the administrator |
|---|---|
| `site-blocks` | adds blocks to the site builder |
| `visitor-scripts` | runs scripts for the visitors of your sites |
| `public-routes` | answers anonymous requests |
| `outbound-http` | calls other servers |

```ts
export const plugin: QdPluginEntryInfo = { id: 'weather', package: '@acme/server-plugin-weather', capabilities: ['site-blocks', 'visitor-scripts', 'public-routes', 'outbound-http'] };
```

The host checks what a plugin uses against what it declared: `site.blocks.register(pack, 'weather')` refuses a pack from a loaded plugin that did not declare `site-blocks` (and `visitor-scripts` for a pack with scripts), with a log line that names the missing capability. A plugin the server did not load (the host's own code) is not checked. `npm run sync:plugin-config` writes `capabilities` into `package.json`.

### Plugin dependencies

A plugin declares the plugins (or capabilities) it needs; the server loads them first, and a plugin whose dependencies
are missing is not loaded instead of failing at runtime. The plugin store installer installs them with it and protects
the plugins that need them. The same contract on the Python and .NET servers (shared test vectors).

**Declaring.** Four fields, in the `qodalis` block of `package.json` (what the plugin store indexes) and/or the entry's
`plugin` (a field there wins over the package's):

```ts
export const plugin: QdPluginEntryInfo = {
    id: 'store',
    package: '@acme/server-plugin-store',
    requires: { contacts: '>=1.2', users: 'before:*' }, // hard: not loaded without them
    optional: { search: '*' },                           // loaded first when present and in range; never blocks
    requiresCapability: ['messaging.email'],             // hard: any loaded plugin that provides it
    provides: ['store'],                                 // capabilities (its own id always)
};
```

```json
"qodalis": { "kind": "server", "plugin": "store", "entry": "./dist/plugin.js", "requires": { "contacts": ">=1.2" } }
```

- Keys are plugin store ids (`users`, `data-explorer-postgres`); capabilities match `^[a-z0-9][a-z0-9._-]{0,63}$`
  (`messaging.email`) and are, by convention, the name of the service the provider shares.
- `before:<range>` (or `{ "range": "*", "order": "before" }`): the plugin extends the other one and loads **before**
  it (users-postgres gives users its stores). Presence and version are checked the same way.
- A package the host installed without an entry (`mountPlugin`, `addModule`) counts as a loaded plugin whose id is its
  package name without scope and `server-plugin-` (`@qodalis/server-plugin-users` -> `users`).
- An invalid declaration (bad id or capability, a range that cannot be read, a plugin requiring itself) never throws: the
  dependency is `invalid` (and, when hard, the plugin `needs-dependencies`).
- `npm run sync:plugin-config` writes an official entry's declarations into its package.json.

**Ranges.** `*` or empty (anything); comparators separated by spaces, all of which must hold: `>=1.2`, `>1.0`, `<2`,
`<=1.2.3`, `=1.2.3`, `^1.2` (`>=1.2.0 <2.0.0`; `^0.3` = `>=0.3.0 <0.4.0`), `~1.2` (`>=1.2.0 <1.3.0`), `1.2.3` (exact),
`1.2` (a prefix: `>=1.2.0 <1.3.0`). Alternatives with `||` (`^1.0.0-beta.30 || ^3.0.0`; an empty alternative is invalid); no `x`. A comparator without a prerelease tag compares the release only, so
`1.0.0-beta.35` satisfies `>=1.0`; one with a tag uses semver precedence (`>=1.0.0-beta.36` refuses `1.0.0-beta.35`).
Versions are normalized first (Python's `1.0.0b35` is `1.0.0-beta.35`, a leading `v` and `+build` dropped); a version
that cannot be read satisfies only `*`. `satisfiesPluginVersionRange(version, range)` in the abstractions.

**Statuses.** A plugin with a hard dependency `missing`, `incompatible` (outside the range), `invalid` or in a `cycle`
is `needs-dependencies`: it registers nothing and startup goes on. So is a plugin whose dependency did not load at its
turn (failed, needs configuration, needs dependencies itself): `not-loaded`. `serverPlugins.states()` and the installed
plugins (`GET /api/v1/qd/plugins/installed`, with `pluginId`) carry `requires`, `optional`, `requiresCapability`,
`provides`, `dependencies` (each `{ kind, id, range, order?, status, version?, providedBy?, message? }`) and
`dependents`; `installed.json` keeps `status: "needs-dependencies"` with `unmetDependencies`. The log says
`store needs dependencies: contacts (missing), messaging >=1.2 (found 1.1.0)`, and the notification
`plugin.needs-dependencies:<id>` ("Plugin store needs other plugins") is resolved once it loads.

**Services between plugins.** `context.services` stays; `context.provide(name, value)` shares a service remembering
its provider (a warning when another plugin replaces it), and `context.plugin(id)` describes a plugin or host package
of this start, `{ id, version, status }` (undefined when none, or one that loads later): how a plugin checks an
optional dependency, `if (context.plugin?.('search')?.status === 'loaded')`. Interfaces of shared services belong in
small `*-abstractions` packages versioned with their provider (a convention).

**Installing.** The admin plugin's server plugin store (`/api/v1/qd/server/marketplace`) reads the four fields from
the plugin store's version records (an older plugin store without them: no dependencies, as before):

- `GET /plan?action=install|update|remove&name=<id>&version=<v>`: what the change does: `install` and `update` (the
  plugins installed or updated with it: the newest version in range that this server can install), `satisfied`,
  `optional` (listed, never installed), `capabilities`, `conflicts` (`missing`, `incompatible`, `invalid`,
  `needs-setup`, `blocked`, `capability`, `breaks-dependent`) and `dependents`; `ok` is false with conflicts (install,
  update) or dependents (remove). A capability nobody present provides is never installed automatically: the
  conflict names the plugin store's providers.
- `POST /installed { name, version?, dependencies? }` installs what it requires first (dependencies before
  dependents, each package's integrity checked, marked `auto: true`), then the plugin; `installed` lists them in order.
  `dependencies: false` installs it alone (it shows `needs-dependencies`). A conflict: `409 { error, code:
  "dependency-conflict", plan }`; a failure stops there: `{ error, code: "dependency-failed", failed, installed }`.
- `PUT /installed/{name} { version?, force? }` installs what the new version requires; `409 { code:
  "breaks-dependents", plan }` when an installed plugin requires a range it leaves, unless `force`.
- `DELETE /installed/{name}?force=true`: `409 { code: "has-dependents", dependents }` while installed or loaded
  plugins require it (or a capability only it provides), unless `force`.
- `GET /api/v1/qd/plugins/dependencies`: the graph, `{ nodes: [{ id, package, version, status, source, provides }],
  edges: [{ from, to, kind, range, order?, capability?, status, version?, message? }] }`; a dependency nobody has is a
  node with `status: "missing"`.

**Commands.** `admin plugins deps [id]`: what a plugin requires (a status per line) and what requires it; without an
id, every plugin with dependencies and the problems. `admin plugins install <name> [--no-deps]` installs the plugins it
requires with it (`--dry-run` shows the plan); `admin plugins remove|update <name> [--force]` refuse while installed plugins need it.

**Official plugins.** `users-postgres` requires `users` (`before:*`). The data explorer sources declare
`data-explorer` optional (a source works without it; with it, its rules apply), `public-api` declares `users` optional
(code may pass `users` instead) and `portal` `docs` and `public-api` optional (it needs one of them, or `sections` in
code). The filesystem storages declare nothing: each refuses to load when another storage (the `filesystem` plugin's
included) is set.

### Installing in code

The same entry and settings from code: `builder.addPlugin(entry, options)` (every official package exports its entry:
`usersPluginEntry`, `databasesPluginEntry`, ...). Options of a setting's key become its default with source and origin
`code`; a saved setting (Console, `config set`) overrides it at the next start (origin `setting`); options that are
not settings (a pool, a client, a function) are read by the entry only. Secrets from code are never returned either.

```ts
import { usersPluginEntry } from '@qodalis/server-plugin-users';
import { usersPostgresPluginEntry } from '@qodalis/server-plugin-users-postgres';

const server = createQdServer({
    configure: (builder) =>
        builder
            .addPlugin(usersPluginEntry, { defaultAdminPassword: process.env.ADMIN_PASSWORD })
            .addPlugin(usersPostgresPluginEntry, { connectionString: process.env.DATABASE_URL }),
});
await server.serverPlugins.ready();
```

Plugin settings are kept by the server's config store; while it keeps them in memory (no `config.store`), in
`<dataDir>/plugin-settings.json` (mode 0600), so they survive the restart they wait for. A config entry carries
`origin`: `code`, `setting` or `default` (`source` stays the store kind: `runtime`, `file`, `database`, or `code`).

| Official plugin | From the plugin store and code | Settings |
|---|---|---|
| weather, aws, docs, jobs, audit | yes | weather `defaultLocation`; aws `region`, `profile`, keys (secrets); docs `folder`, `basePath`, `title`, `name`; audit `maxEntries`; jobs its own `jobs` provider and `jobs-definitions` (database, definition files, HTTP allowed hosts) |
| filesystem, filesystem-json, filesystem-s3, filesystem-sqlite | yes | folders (required), a JSON file, an S3 bucket (required; keys as secrets), a SQLite file |
| data-explorer-postgres, -mysql, -mssql, -mongo, -redis, -elasticsearch, -sql | yes | one source each: name, connection (a required secret), read-only (default), timeout, rows |
| data-explorer | yes | rules for every source: read-only for all, a row cap, a rate limit |
| users, users-postgres | yes | users (`users-plugin`): root password (secret), protect the server, tokens without expiry, link approval page; users-postgres: connection string (required secret), schema, table prefix |
| identity, identity-github | yes | identity: sign-up, sign-up groups, link by email, allowed email domains, password sign-in; identity-github: client id, client secret (secret), enabled, allowed organizations; `publicUrl`, `secret`, `allowedReturnOrigins`, `onSignUp` from code |
| config-redis | yes | URL (required secret), key prefix, expiry |
| logs-seq | yes | Seq URL (required), API key (secret), service name (empty: the host's package name), minimum level (`DEBUG`..`ERROR`, default `INFO`), read history (default on): the logs are sent to Seq and the Console's Logs page reads them from there |
| databases | yes | name, dialect, connection (required secret), migrations folder, apply on startup |
| content | yes | database (a databases plugin database; empty: in memory), public base URL, feed title and description, cache seconds; `sources` and `configure(builder)` from code |
| flows | yes | database (empty: in memory), definition files and directory, definition mode, HTTP allowed hosts, max run seconds, run retention days, worker interval, parallel runs; `steps`, `secrets` and `configure(builder)` as options |
| tasks | yes | database (empty: in memory), who may create projects, days a deleted task is kept, default statuses |
| messaging | yes | database (empty: in memory), secret, public URL, messages per recipient per hour, retention days, dev provider (`console`, `capture`); `recipientResolver` and `configure(builder)` from code; the provider packages (`messaging-smtp`, `-resend`, `-fcm`, `-telegram`) have no settings of their own: they add provider types |
| docker | yes | endpoint (required; no default), TLS files and verify, more hosts (JSON), read only, hide and protect patterns, timeout; the demo server enables it only with `QD_DOCKER_ENDPOINT` |
| public-api, portal | yes | public-api: path, title, OpenAPI file, server URL, quota, retention (needs the users plugin); portal (`portal-plugin`): path, name, logo (needs docs or public-api) |
| admin | code only | it hosts the Console and the plugin store |

## Console extensions

A plugin can add its own pages to the Qodalis Console. It serves an ES module (built with
`@qodalis/console-kit`, so it looks like the Console) and registers it; the Console
lists the page in its navigation for users holding `permission`, loads the module when the page is
opened and mounts it. Contract: [qodalis-console `docs/extensions.md`](https://github.com/qodalis-solutions/qodalis-console/blob/develop/docs/extensions.md).

```ts
cli.builder.addConsoleExtension({
    id: 'billing', // /qd/admin/x/billing
    title: 'Billing',
    titles: { de: 'Abrechnung' },
    icon: '💳',
    group: 'data', // overview, operations, data, access, system; account: in the account menu (the signed-in user's menu) instead of the sidebar
    permission: 'billing:read',
    entry: '/billing/admin/extension.js', // served by your plugin, same origin
    styles: ['/billing/admin/extension.css'],
});
// or from a plugin result: cli.mountPlugin({ ..., consoleExtensions: [ ... ] })
```

The admin plugin lists them at `GET /api/v1/qd/console/extensions` (behind the Console's
sign-in). Every page is listed whatever the caller's permissions; the Console hides what the user
may not see and the plugin's own API enforces access. Invalid entries fail startup
(`invalid Console extension: <reason>`, `Console extension already registered: <id>`).

Two optional fields: `widgets` (slots the module fills besides its page: `overview`, cards on the Console's
Overview; `palette`, entries of its command palette) and `search` (a path below the page ending where search
text goes, e.g. `/?q=`: the palette offers "Search <title> for …").

### Pages the plugins bring

The Console core holds only the server's own pages; every plugin page is a Console module
(`@qodalis/console-module-<name>`) that the plugin owning its API embeds and serves at
`/qd/modules/<id>` (outside the API, so the Console loads it without a token):

| Page | Registered by | Permission | Leave it out |
|---|---|---|---|
| Jobs (Overview cards, palette entries, search) | jobs plugin | `jobs:read` | `new QdJobsBuilder().setConsoleDir(false)` |
| Audit (search) | audit plugin (served by the users plugin with the audit plugin it adds) | `audit:read` | `new QdAuditBuilder().setConsoleDir(false)` |
| API tokens | users plugin (not in guard-only mode) | none: each user sees their own | `new QdUsersBuilder().setConsoleDir(false)` |
| Filesystem | the server, with a file storage provider | `files:read` | `builder.setConsoleModuleDir('filesystem', false)` |
| Data explorer | the server, with a data explorer provider | `data:query` | `builder.setConsoleModuleDir('data-explorer', false)` |
| Databases (Overview cards) | databases plugin (at `/qd/databases`) | `databases:read` | `new QdDatabasesBuilder().setConsoleDir(false)` |
| Content | content plugin (at `/qd/content`) | `content:read` | `new QdContentBuilder().setConsoleDir(false)` |
| Messaging | messaging plugin (at `/qd/messaging`) | `messaging:read` | `new QdMessagingBuilder().setConsoleDir(false)` |
| Flows | flows plugin (at `/qd/modules/flows`; the Console module is not published yet, so the page appears once `@qodalis/console-module-flows` is installed or `FLOWS_CONSOLE_DIST` points `npm run copy-console` at a build) | `flows:read` | `new QdFlowsBuilder().setConsoleDir(false)` |
| Docker (Overview card) | docker plugin (`QdDockerBuilder`, or its entry point) | `docker:read` | `new QdDockerBuilder().setConsoleDir(false)` |
| Weather (Overview card) | weather plugin (`QdWeatherBuilder`, or its entry point) | none | `new QdWeatherBuilder().setConsoleDir(false)` |

Each package copies its module's build into its `console/` folder at build/pack time (`npm run copy-console`: the
sibling `qodalis-console/modules/<name>/dist`, else the npm package
`@qodalis/console-module-<name>`); a package without the build
shows no page.
`setConsoleDir(dir)` / `setConsoleModuleDir(id, dir)` serve another build. A plugin of your own does the same
with `consoleModulePage(dir, { id, title, ... })` from `@qodalis/server-abstractions` and returns it in its
result's `consolePages`.

## Flows

Flows are automations: a **trigger** (manual, event, schedule or webhook) and **steps** (commands, HTTP calls, events, notifications, waits,
branches, loops, subflows, tasks for people), written in the Console's builder, as YAML or in code, kept as a draft and published
versions, and run durably with retries and history ([`@qodalis/server-plugin-flows`](plugins/flows/README.md), HTTP at `/api/v1/qd/flows`).

- **Definitions** can live in the Console, in YAML (`flows import|export|validate`), in files and folders (`*.flow.yaml`, source `demo-flows` in the demo) or in code
  (`addFlow`, `addFlowFiles`, `addFlowDirectory`, `addDefinitionSource`). A flow from a file or code is owned by its source (`origin`), read-only in the Console,
  and follows its file. **One bad file never stops the plugin**: the other files load, the faulty file keeps what it defined at the last good load, and the
  fault is reported (the source's `error` and `faults`, an attention item, the notification `flows:source:<id>`, the event `flow:source-error`).
- **Tracing and debugging**: every queued or waiting run says what it waits for (`waitingFor`: task, event, timer, retry, subflow, debugger, queue, worker);
  a run started with `debug: true` records a trace per step, can pause before each step or at breakpoints, mocks steps and answers with `step`, `continue` or `stop`
  (`flows run --debug --pause --break --mock`, `flows run show|trace|debug`, MCP `flows_run_explain`).
- **Tasks for people**, custom actions with their own permissions, secrets read only as bare references (`secrets.NAME`, variable `QD_FLOW_SECRET_<NAME>`),
  parameters, lanes, `wait_for_event` (one event type; the wait is a row in the database, so any copy can deliver it), `databases.query`, steps shared by other plugins
  (`messaging.send`, `jobs.trigger`) and the host's own (`addStep`).
- **Triggers on events**: a flow starts on a declared event that triggers (`triggers: false`, user-only types and permission-scoped types the flow does not hold are
  refused when saving and at run time). The trigger is the batch group `flows.triggers`: its handler returns when the runs are stored and throws when the store fails, so
  the event is delivered again (runs keep a dedup key, a repeat starts nothing twice).
- Permissions `flows:read|edit|publish|run|admin`, the terminal `flows ...`, 25 MCP tools, the Console page Flows. Settings, YAML, parameters, tasks, custom actions and
  the full API are in the plugin's README.

## Jobs defined at runtime

The jobs plugin ([`@qodalis/server-plugin-jobs`](plugins/jobs/README.md)) also runs jobs that people define, not only jobs written in code: a **definition**
(`name`, `run`, one of `schedule`, `interval` or `on_event`, `permissions`, `params`, `timeout`, `retry`, `notifyOnFailure`) of kind command, HTTP, flow or a
custom action, with versions and restore, created in the Console, from YAML files (`demo/jobs/*.job.yaml`) or in code. Creating and editing needs
`jobs:edit`; `jobs:manage` starts, pauses and tests. An `on_event` job starts from a declared event (the bus group `jobs.events`: its handler returns when the job
was handed to the scheduler and throws when the scheduler fails; a job may start twice after a crash between its start and the acknowledgement), keeps the event
chain (two jobs that start each other stop at 16 hops) and with the flows plugin may carry a `filter`. Storage is a JSON file or the `database` setting (tables
`QdJobDefinitions`, `QdJobDefinitionVersions`). The API is `/api/v1/qd/jobs/definitions`, the terminal `jobs definitions ...`, the MCP tools `jobs_definitions_*`;
details in the plugin's README.

## The health list

`GET /api/v1/qd/status/services` (the Console's System page, Health tab) is never empty on a running server: what the server depends on is registered **when it starts**, with an id, a name and a description that says what it is, and has the state it has. An entry is `unknown` only for something not used or checked yet; `failing` entries (and only those) are what the attention list and the Overview's "Needs attention" show, so a healthy server shows nothing there.

| id | name | description | `ok` when | `failing` when |
|---|---|---|---|---|
| `events` | Events | the transport in use: `memory`, `database (PostgreSQL)`, `RabbitMQ` | the transport started | it cannot start or a publish or read fails; `ok` again after it recovered |
| `cache` | Cache | the store in use: `memory`, `Redis`, `hybrid (memory and Redis)` | the store started; for Redis and the hybrid store, after a ping at start answered | a store call fails, or the ping at start did |
| `config` | Settings store | the store in use (`JSON file (qd-config.json)`, `Redis (...)`); listed only when settings are stored, not while they stay in memory | the store was read | it could not be read |
| `config:reload` | Settings reload | only while a section is behind | | a section could not be reloaded |
| `copies:<key>` | | the problems of [Copies](#copies-heartbeats-and-problems) | | the problem holds |

`events` and `cache` are `ok` as soon as they started and really answered (the start is their first check: the memory store at once, Redis and the hybrid store only after a ping at start, `failing` with the error when it fails; the events transports connect at start). An entry is never `ok` before what it describes was started or contacted. Plugins list what they reach outside the process the same way, with `registerPluginHealth(services, id, name, description)` (`@qodalis/server-abstractions`; the registry is the plugin service `health`): registered at start, `ok` after the first successful use or an existing cheap check, `failing` after a failed one, removed when the plugin stops (`unregister`: reports for that id that arrive later, such as a request still in flight, are ignored until it is registered again; an id that was never registered is created by its first report; a removed Docker host leaves at once; a Docker request that timed out or was aborted on a working connection does not mark the host failing, only a failed connection does). No plugin adds a periodic network check of its own for this. Ids are `<plugin>` or `<plugin>:<what>`:

A description or a `lastError` of the health list never shows a URL's credentials: of every `scheme://...` in them only the scheme, host, port and path stay (no user info, query or fragment), and a configured value that is not a URL shows as `configured`. `redactUrl(value)` and `redactUrlsInText(text)` (`@qodalis/server-abstractions`) are the helpers; the health list applies the second to every description and error it gets, and the Plugin store and npm registry entries apply the first to their configured URLs.

| plugin | id | name | description | `ok` after | `failing` after |
|---|---|---|---|---|---|
| databases | `databases:<name>` | Database: `<name>` | `PostgreSQL`, `MySQL`, `SQL Server`, `SQLite` | a session was opened on it (any user of the connection: the jobs, flows, reports, content and messaging stores, the events transport) | opening a session failed (the connection; a query that fails inside a session does not count) |
| messaging | `messaging:<provider id>` | Messaging: `<provider id>` | `<type> provider` (not for `console` and `capture`) | the provider accepted a send | a send failed with a temporary error (a permanent one is about the message) |
| docker | `docker:<host>` | Docker: `<host>` | the endpoint | the engine answered (any status) | the engine could not be reached |
| weather | `weather` | Weather | Open-Meteo | a call was answered | a call failed or answered 5xx |
| identity | `identity:<provider id>` | Sign-in: `<title>` | `<title> sign-in` | a profile was read | the provider failed (not a person's refusal) |
| admin | `plugin-store` | Plugin store | its URL | an update check read it | an update check could not |
| admin | `npm-registry` | npm registry | its URL | an update check read it | an update check could not |

While a Redis store fails (`cache`, `config`) the server fails fast for 1 second after a timeout, pings the store every 5 seconds until it answers (so an idle server recovers by itself) and answers settings requests 503 `store_unavailable`; what it does and its limits are in [Redis: what happens when it is down or slow](plugins/cache-redis/README.md#redis-what-happens-when-it-is-down-or-slow).

The jobs, flows, reports, content and users stores and the events-database transport reach their database through a `databases:<name>` entry; the Redis cache and settings stores and the RabbitMQ transport are `cache`, `config` and `events`.

## Server events

`createQdServer` creates one event bus (`eventBus`). Everything that changes something publishes on it, and the
events WebSocket is one subscriber of `*` that sends each event to the sockets its **declaration** allows. The .NET and
Python servers publish the same events.

```typescript
import { createQdServer, eventFields } from '@qodalis/server-node';

const { eventBus, builder } = createQdServer({ /* ... */ });

// 1. Declare the type: who may receive it, and which fields of its data leave the server
builder.pluginServices.get('events.catalog').add('billing', [
    { type: 'invoice:paid', description: 'An invoice was paid', group: 'Billing', audience: { permission: 'billing:read' }, schema: eventFields('invoiceId', 'actor') },
]);

// 2. React in code: '*', 'job:*' or an exact type (a broadcast subscriber of this copy) ...
eventBus.subscribe('job:failed', async (event) => alerts.send(`Job ${event.data.jobId} failed`));

// ... or as one handler of a group: of all copies that subscribe with the group, one gets each event (at least once)
eventBus.subscribe('invoice:paid', async (event) => ledger.record(event.id, event.data), { group: 'billing.ledger', maxAttempts: 5 });

// 3. Publish
await eventBus.publish('invoice:paid', { invoiceId: 'inv-42', actor: 'alice' });
```

### Who receives an event: declarations decide

The bus decides once, from the type's **declaration** (the publisher's `audience` argument only names the user, `{ userId }`).
A type nobody declared is `internal`: in-process subscribers get it, no socket does.

| `audience` in the declaration | Delivered to |
|---|---|
| `'internal'` (or no declaration) | in-process subscribers only |
| `'authenticated'` | every signed-in socket (every socket on a server without sign-in) |
| `{ permission: 'jobs:read' }` | sockets whose user has the permission |
| `{ user: true }` | the user the publish names (`{ userId }`) |
| `{ permission, user: true }` | the user **or** anyone with the permission |

The declaration also has `schema` (a JSON Schema of `data`: **only the top-level properties it names leave the server**, and a
result over 16 KB is `{ "truncated": true }`; a declaration without one gets the fields of its `sample`), `local: true` (the event
never leaves this process: no group, no other copy), `triggers: false` (a flow or job never starts from it; a type whose audience is
one user never triggers either) and `publishable: true` (a person or a flow may publish it). Old declarations with `permission: 'x'`
still work as `audience: { permission: 'x' }`, and one with neither is `internal`; each plugin gets one deprecation warning.

**Ownership and chains.** The bus stamps `source` (a plugin's view always uses its own id and cannot name another); a declared type
belongs to the plugin that declares it, so another source's publish is refused unless the type is `publishable`. An event published
while a handler runs takes that event as its cause (`causationId`, `correlationId`, `hops + 1`); a chain over 16 hops is dropped
(logged once per type per minute).

### Sockets

| Path | Protocol |
|---|---|
| `/ws/v2/qd/events` | **v2**: JSON frames. The server says `hello` (`{ op, v: 2, instanceId, limits }`); a socket receives nothing until it sends `{ op: 'subscribe', id, patterns: ['job:*', 'flow:run-failed'] }` (answers `subscribed`; at most 32 subscriptions of 16 patterns; `unsubscribe`, `ping`/`pong`); events arrive as `{ op: 'event', subs: [ids], event: { id, type, time, source, correlationId?, causationId?, data } }`; `{ op: 'lagged', dropped }` after drops; `{ op: 'error', code: 'bad_frame' \| 'bad_pattern' \| 'too_many_subscriptions' }` |
| `/ws/v1/qd/events`, `/ws/qd/events` | **v1** (deprecated, kept for the web CLI's packages): the flat message `{ ...data, type, timestamp }`, an implicit subscription to `*`, the same audiences, schemas and limits |

Rules for every socket of the server: an upgrade with an `Origin` that is neither the server's own nor in `allowedOrigins` is refused
with 403, with or without sign-in (on a server without sign-in the server's own origin is `localhost`, an IP address or a host listed in
`allowedHosts` / `QD_ALLOWED_HOSTS`: a `Host` that merely equals the `Origin` proves nothing, because DNS rebinding makes any page "same origin";
such a server answers a domain name that is not listed with 403 `host_not_allowed`, on HTTP and on upgrades); with an auth provider an events socket needs a `?ticket=` (401 without); what a socket receives is
checked against its user's permissions **now** (resolved again when a user, group or token changes and every 30 seconds), so
removing a permission stops the events at once. Limits (option `sockets: { perUser: 20, total: 1000, queueEvents: 1000, queueBytes: 4 MB }`):
HTTP 429 beyond the number of sockets, inbound frames at most 8 KB (close 1009) and 20 per 10 seconds (close 4408), a socket whose
queue is full drops events (counted, v2 is told with `lagged`) and one that stays full for 30 seconds is closed with 4409. Sends never
block the publisher or other sockets.

### Transports, groups and dead letters

The bus runs over a transport (`IQdEventTransport`, `builder.setEventTransport` in a plugin as `MountablePlugin.eventTransport`); the
default is **memory** (one process). A broadcast subscriber receives every matching event published by this copy; a **group**
subscriber (`<plugin>.<purpose>`, one handler per process) receives each matching event on one copy, at least once: a handler that
throws, runs over 60 seconds or whose copy dies is tried again after 5 s, 30 s, 3 min, 18 min and 18 min again, and after
`maxAttempts` (default 5) the event is a **dead letter** of the group (`events dead-letters --group <g>`, replay or discard). The
memory transport finishes a synchronous handler before `publish` resolves; an asynchronous one goes on in the background. Events
published before the server finished mounting are held (at most 10,000) and sent in order when it starts. `publish` never rejects: when
a transport refuses an event the service `events` is reported failing and the event still reaches this copy's broadcast subscribers.
The **database** transport (plugin `events-database`, [`@qodalis/server-plugin-events-database`](plugins/events-database/README.md), needs the
databases plugin) keeps events, groups and deliveries in the database, so copies of the server see each other's events and a group acts
once across copies, with retries and dead letters that survive a restart. A group's `parallel` option (1 to 100, default 10) is how many
of its deliveries one copy runs at once on a durable transport. The **outbox** (`databases.outbox(name).enqueue(session, type, data?,
audience?, options?)`) writes an event in the transaction of a change and relays it afterwards, in order, from one copy at a time.
The bus checks every event before a transport sees it: `type` at most 200 characters, `id` 64, `source` 100, `data` 256 KB as JSON (a larger one is refused and logged; the HTTP route and `events publish` answer 400 `invalid_event`). A `data.timestamp` is the event's time only when it is ISO 8601 and server code published it; `events publish`, the HTTP route and a `publish_event` step always get the server's time. When a database transport batch fails, its events are written one by one and only the ones that fail are refused. A plugin's `eventBus`, `eventRelay` and the raw broadcast of its auth provider publish as that plugin.
The **RabbitMQ** transport (plugin `events-rabbitmq`, [`@qodalis/server-plugin-events-rabbitmq`](plugins/events-rabbitmq/README.md), url and a signing secret of 32+ characters) does the same with the retry and dead queues in the broker; its messages are signed CloudEvents. A **batch group** (`bus.subscribeBatch(pattern, handler, { group, maxBatch?, maxAttempts? })`, `maxBatch` 1 to 200, default 50) gets a list of what is ready, one call at a time per copy, and succeeds or fails as a whole; `flows.waits` (200) and `flows.triggers` are batch groups.
A group handler returns when its work is done and throws when it fails (the event is then delivered again): `flows.triggers` returns after its runs are stored (the runs keep their dedup key, so a repeat starts nothing twice), `jobs.events` after the job was handed to the scheduler (a job may start twice after a crash between its start and the acknowledgement). A failed read of a flow's permissions is not remembered.
The existing subscribers are groups: `flows.triggers`, `flows.waits` (waits are rows of `QdFlowEventWaits`), `jobs.events` and
`identity.links`.

### API, commands and permissions

| Route (`/api/v1/qd/events`) | Permission | Answer |
|---|---|---|
| `GET /catalog?q&source&page&size` | `events:read` | the declarations (a type whose audience the caller is not in has no `schema` or `sample`) |
| `POST /publish` `{ type, data? }` | `events:publish` | 201 `{ id, type }`; 403 `reserved_event_type` (a declared type that is not `publishable`: the core types `cache:invalidated`, `config:changed`, `server:heartbeat`, `log:remote`, `events:group-changed` and the plugins' `flows:actions-changed`, `messaging:providers-changed` belong to the server; `events publish` and a flow's publish-event step refuse them the same way), 400 `invalid_data` |
| `GET/POST /types`, `PUT/DELETE /types/{type}` | `events:read` to list, `events:admin` to change | custom `app:…` types (at most 200), kept in the config store |
| `GET /transport` | `events:read` | `{ name, durable, instanceId, groups }` |
| `GET /history?type&q&correlationId` | `events:read` | the last 1,000 events this copy saw, newest first, by the caller's audience and schema (`events:admin`: all, with all data) |
| `GET /connections` | `events:admin` | open sockets: protocol, user, address, subscriptions, sent, dropped |
| `GET /subscribers` | `events:admin` | who reacts to events: flows, runs waiting for an event, jobs, handlers and sockets (`type`, `kind`, `q`, `page`, `size` up to 500; `incomplete: true` when a plugin did not answer in 2 s) |
| `GET /stats?types&subscribers&copy` | `events:admin` | the numbers **summed over the copies** (`copy=<instanceId>`: one copy's, from its heartbeat; 404 `unknown_copy`): `{ enabled, instanceId, instances, since, totals: { published, delivered, failed, pending, inFlight, dead, socketsSent, socketsDropped, connections, rates: { published, delivered, failed } }, types: [{ type, published, delivered, rate, lastPublishedAt? }], subscribers: [{ key, kind, source, group?, id?, title?, delivered, failed, retried, deadLettered, pending, inFlight, dead, rate, lastDeliveredAt?, lastFailedAt?, lastError? }] }`; `rates` are per second over the last minute; `types` and `subscribers` are the busiest first (10 by default, 100 at most; the subscribers with failures, dead letters or a backlog come first); `{ enabled: false }` when the numbers are off |
| `GET /stats/history?from&to&step&type&subscriber` | `events:admin` | `{ enabled, step, points: [{ t, published, delivered, failed, pending, inFlight, dead }] }` for the totals, one type or one subscriber key (404 `no_history` when it was never among the 50 busiest of an interval); `from`/`to` are epoch seconds (default: the last hour); `step` 10 within the last hour, else 300; the first three values count what happened in the interval that ends at `t`, the rest are gauges |
| `GET /types/<type>/stats`, `GET /subscribers/<key>/stats` | `events:admin` | the numbers of one, with the last hour of its history (`points` is empty when it was not among the busiest); 404 `unknown_type` / `unknown_subscriber` |
| `GET /history?subscriber=<key>` | `events:admin` | what one subscriber received, for a transport that records its deliveries; the memory, database and RabbitMQ transports do not, and answer `{ items: [], total: 0, recorded: false }` |
| `GET /dead-letters?group` | `events:admin` | `{ items, total }` |
| `POST /dead-letters/replay`, `POST /dead-letters/discard` | `events:operate` | body `{ group, ids?, confirm?, before? }`. With `ids` (a non-empty list of strings, at most 500: `[]`, `null` and anything else is 400 `invalid_request`, more than 500 is 400 `too_many_ids`): `{ replayed }` / `{ discarded }`; without `ids`, it is the group's replay-all / discard-all: `{ replayed, more, before }` (500 a call). Like every group action it refuses an anonymous caller on a server without sign-in, needs `confirm=<group>` for a system group (409 `confirm_required`) and is audited as `events.replay` / `events.discard` |
| `GET /groups?q&page&size` | `events:admin` | the groups, which are the queues: `[{ group, pattern, source, title?, system?, purge, pauseEffect?, state: running \| paused, durable, parallel, ratePerSecond?, maxAttempts, pending, inFlight, dead, consumers }]`; a copy's own broadcast group (`instance.*`) is never listed. `durable` says whether a pause survives a restart; `consumers` is 1 when this copy consumes the group, else 0 (the other copies are not counted yet) |
| `POST /groups/<group>/pause`, `/resume` | `events:operate` | `{ group, state, previous, durable, pauseEffect? }`. A paused group starts no new deliveries; what runs finishes; deliveries claimed and not started go back without counting an attempt. 404 `unknown_group` (also for `instance.*`), 409 `not_supported_by_transport` |
| `POST /groups/<group>/purge` | `events:operate` | `{ group, purged }`: drops the group's pending deliveries, never the ones in flight, the dead letters or the events (other groups still get them). 409 `not_purgeable` for a group declared `purge: false` (`identity.links`) |
| `POST /groups/<group>/dead-letters/replay-all`, `/discard-all` | `events:operate` | `{ group, count, more, before }`: at most 500 per call (a `before` that is not a readable time is 400 `invalid_request`, here and on the older routes). Repeat while `more`, sending the `before` of the answer back (query or JSON body): only dead letters that failed before the run began are handled, so a handler that fails at once cannot keep it going |
| `GET /scheduled?type&page&size` | `events:admin` | the delayed events waiting for their time, due first: `{ items: [{ id, type, source, notBefore, requestedAt, requestedBy?, correlationId?, causationId?, hops, data }], total }`; `type` is a bus pattern. An administrator sees every row, so nothing is filtered by audience and the list is one paged query |
| `DELETE /scheduled/<id>` | `events:operate` | 204; 404 `unknown_scheduled` when it already went out or the caller could not see it (a caller without `events:admin` sees a row only inside its audience) |

A group name is `<plugin>.<purpose>` in lower case; it may not start with the segment `paused` or `instance`, end with the segment `dead`, or contain the segment `retry` followed by another segment (on RabbitMQ those names are queues of another group or of a copy).

A **system group** (`flows.triggers`, `flows.waits`, `jobs.events`, `jobs.run-requests`, `identity.links`) needs `confirm=<group name>` (query or JSON body) on pause, resume, purge, replay-all and discard-all, or the answer is 409 `confirm_required`; it is an acknowledgement, not an access control. Every attempt is audited (`events.group.pause|resume|purge|replay-all|discard-all` with the group and the old and new state or the count, `refused <code>` (`forbidden`, `confirm_required`, `not_purgeable`, `unknown_group`) or `failed <message>`; `events.scheduled.cancel` the same; `events.publish` also for `events publish`). A group this copy did not subscribe is declared by what the transport stored with it (database transport), else the official list above, else it is treated as `system`. On a server without sign-in `events:operate` needs `allowAnonymousAdmin`.

Commands: `events groups`, `group pause|resume|purge|replay-all|discard-all <group> [--confirm <group>]`, `scheduled [--type <pattern>]`, `cancel <id>`, `publish <type> [--data <json>] [--delay <seconds>]`, `catalog`, `list`, `tail [pattern...]`, `transport`, `connections`, `subscribers [--type <type>] [--kind <kind>]`, `stats [--type <type>] [--subscriber <key>] [--top <n>]`, `types [add|update|remove]`,
`dead-letters --group`, `replay --group (--id|--all) [--confirm <group>] [--before <time>]` and `discard --group (--id|--all) --yes` (`events:operate`, like the group actions: `--all` is the group's replay-all / discard-all, at most 500 a call). `scheduled` needs `events:admin`. The permissions are `events:read`,
`events:publish`, `events:admin` and `events:operate` (pause, resume, purge, replay all, discard all and cancelling a scheduled event; only administrators hold it).

#### Copies, heartbeats and problems

Every copy publishes the internal broadcast `server:heartbeat` every 15 seconds on a shared transport (database, RabbitMQ); on the memory transport there is one copy and nothing is sent. The event is declared `internal`, `triggers: false`, `history: false`: it reaches no socket and no history. It carries `{ instanceId, role: "all", version, startedAt, host, plugins: ["id@version"], runs: { jobs, flows, outbox, groups: [consumed groups] }, health: [{ id, name, error? }], status: { cpu, cores, memory }, events: { published, delivered, failed, groups: [{ group, delivered, failed, retried, dead }], types: [{ type, published }] } }`; `status.cpu` is the process's CPU time per wall time in **percent of one core** (the unit of `cpuUsagePercent` of `GET /status`; a process using two cores reads 200, so it can exceed 100; divide by `status.cores` for the machine's share) and `status.memory` the resident memory in MB (`memoryUsageMb`); `runs.jobs|flows|outbox` is `true` (this copy runs it), `false` (the plugin is mounted and not running) or `null` (not mounted here). A copy keeps the last heartbeat of each copy for 2 minutes. Heartbeats come from peers and are treated as data: over 64 KB or malformed ones are dropped and counted (`droppedHeartbeats`), text is cleaned of control characters and cut, lists are capped (200 plugins and groups, 50 health entries and types) and at most 200 copies are remembered.

- `GET /api/v1/qd/status/copies` (`admin:access`): `{ instanceId, transport, heartbeatSeconds, keptSeconds, droppedHeartbeats, items: [{ instanceId, self, role, version, startedAt, host, heartbeatAge, plugins, runs, health, status }], problems: [{ kind, key, title, detail, since }] }`.
- Internal traffic: every row of `types` in `GET /events/stats` (and `GET /events/types/<type>/stats`) carries `internal: true` when the type's declared audience is `internal` (`server:heartbeat`, `log:remote`, ...); `?internal=0` (or `false`) leaves those rows out of `types` and the other rows move up, while the totals keep counting them. The 50 busiest types that get a history point per interval are chosen declared non-internal first, then declared internal, then undeclared. A `local` event (`log:entry`, a captured log line published on this copy only) is not counted as published or delivered at all, since it is not traffic of the deployment.
- `GET /events/stats` adds the other copies' numbers (the totals, each group's delivered, failed, retried and dead, the busiest types' published) and answers `copies`; `?copy=` reads one copy. `consumers` of `GET /events/groups` is the number of copies whose heartbeat lists the group.
- **Problems** (health entries `copies:<key>`, attention items with the path `/events`): `no_consumer:<group>` (a group has a backlog and no copy consumes it; an error), `jobs_not_run`, `flows_not_run`, `outbox_not_run` (the plugin is mounted on some copy and none runs it), `versions`, `plugin_sets`. A problem is reported only after it held 60 seconds without a break, never in the first 60 seconds after this copy started, and not while the events service fails or the transport does not answer.
- A copy's warnings and errors (`log:entry` of level WARN and above) are forwarded as the internal broadcast `log:remote` (at most 20 a second per copy, also enforced by the receiver; `history: false`) and join the receiving copy's log buffer with `copy` (the host name) and `instanceId`, so the logs page shows where a line came from. A forwarded line is never forwarded again. `log:remote` and `server:heartbeat` are declared by the core, so no caller can publish them.
- **The transport is the trust boundary.** Whoever can publish on a deployment's broker or database can already publish any event to every copy, so a heartbeat or a forwarded log line is not authenticated beyond that: the broker's and the database's credentials are the boundary. What the server still guarantees against a broken or hostile peer is that it cannot be exhausted or crashed: of 200 remembered copies the stalest is replaced when a new one comes, the rate buckets of forwarded logs are forgotten after 2 minutes without a line, every number from a peer stops at 2^53 - 1 (sums too), text from a peer loses control, bidirectional and zero-width characters, summed rows are built in one pass and obey the 200 undeclared types budget, and a heartbeat that claims this copy's id is dropped. The CPU is sampled once per heartbeat interval and kept (`status.cpu` is the share of one core over the last interval); building an answer never samples. `/status/live` and `/status/ready` also pass the host-name guard of a server without sign-in.
- Plugins say what they run with `copyRuns: { jobs?, flows?, outbox? }` (functions returning `true`, `false` or `null`) on the object they mount, and `ready` (a promise) when `/status/ready` should wait for them.

#### Groups as queues: delay, rate, pause, purge (contract 28)

A group on a durable transport is a queue; there is no separate queue feature. `subscribe(pattern, handler, { group, ratePerSecond?, purge?, pauseEffect? })`:

- **`ratePerSecond`** (0.1 to 1,000, in code only): a copy starts at most that many deliveries of the group per second (a token bucket of `max(1, rate)` tokens). It is per copy, like `parallel`: **N copies give N times the rate**. The database transport claims only as many deliveries as it can start now, so a low rate never lets a lease run out for work that did not start; RabbitMQ limits the prefetch to `ceil(rate)` and starts with tokens.
- **Pause and resume**: memory, this copy only (lost on a restart); database, a column read by every copy with its poll (within a second by default, always within 5); RabbitMQ, a durable marker queue `qd.events.<deployment>.paused.<group>` in the broker (it exists: paused; deleted: running), so every copy on any host reads the same state with a passive declare on a channel of its own, at start, when a group is added, on the internal event `events:group-changed` and every 60 s; two pauses of different groups cannot overwrite each other, the answer is `durable: true`, and a copy never consumes for a group whose state it could not read. No config store or settings file is involved. The database transport reads a group's state before its first delivery after a start, so a paused group stays paused. A paused or rate limited group of the memory transport that is full (100,000 waiting) refuses only its own deliveries (the event still reaches every other group and every broadcast subscriber; the warning comes once a minute per group) instead of dead-lettering events nobody attempted. `pauseEffect` is the sentence the Console shows ("No flow is started by an event while this is paused").
- **Purge** drops pending deliveries only (database: not under a live lease, which includes deliveries waiting for a retry; RabbitMQ: the group queue and its four retry queues; memory: the group's queue). `purge: false` refuses it.
- **Delayed events**: `publish(type, data, audience, { notBefore })` (an ISO time with a zone, at most 7 days ahead; earlier than now is published at once), `POST /events/publish` with `notBefore` or `delaySeconds` (not both: 400 `invalid_event`), `events publish --delay <seconds>`, the `publish_event` step's `delaySeconds`, and the outbox's `delaySeconds` (stored as the absolute time). `notBefore` must be a real calendar time (`2026-02-30T...` and hour 24 are 400). A delayed event's data is at most 16 KB (400 `invalid_event`), one signed-in person or token holds at most 500 scheduled events (429 `too_many_scheduled`; code that schedules is limited by the store's cap only) and the memory store holds at most 16 MB of data; every cap is part of the insert, never count-then-insert. The event is not on the transport until it is due: it is a row of the scheduled events store, and when it is due one copy claims the row (a conditional update, a 60 s claim) and publishes it as an ordinary event with **the same id, `timestamp` = the release time and `requestedAt` = the time it was asked for**. A sweep runs every 5 s on its own timer and keeps claiming pages of 20 until one comes back short; a row is deleted as soon as the transport took the event (before any local handler runs), a row whose claim is about to lapse goes back to the next sweep, and a row whose publish failed stays and is retried. A database store judges what is due by the database's own clock, so copies whose clocks differ agree. The released event takes the audience of the type's declaration as it is then (the stored one only for an undeclared type). The store is in memory for the memory transport (at most 10,000, lost on a restart), a table in the database of the `events-database` transport, and for RabbitMQ a table of the database named by the plugin's `scheduleDatabase` setting; without one a delayed publish is refused with 409 `delay_needs_database`. At most 100,000 rows in a database (429 `too_many_scheduled`). `IQdEventBus.publishChecked` is `publish` that rejects on a refusal (the route, the command and the step use it).

### Event envelope and catalog

In-process subscribers receive each event with an envelope: `id` (UUID v4), `source` (the publisher: `core` for the server itself, a plugin's package id for the bus a plugin receives, `manual` for `events publish`),
`correlationId` and `causationId` (optional, to follow a chain of work) and `hops` (how many events caused this one,
0 for a first event; a consumer that republishes passes `hops + 1`). Publishers set them in the fourth argument:

```typescript
await eventBus.publish('invoice:paid', { invoiceId: 'inv-42' }, undefined, { correlationId: 'order-7', hops: 1 });
```

The envelope is **not** part of the WebSocket message (a `data` field such as `id` would collide); the flat message
above does not change.

Plugins and the core declare the event types they publish; the catalog lists them. A plugin result's `events` is
`[{ type, description, group, audience, schema?, sample?, local?, triggers?, publishable? }]` (`audience` is `'internal'`, `'authenticated'`, `{ permission?, user? }`; `schema` a
JSON Schema of `data`, `sample` an example), added when the plugin is mounted. Declaring one type from two sources fails the mount,
naming both. The catalog is the plugin service `events.catalog` (`add(source, entries)`, `all()`, `find(type)`).

- `GET /api/v1/qd/events/catalog?q=&page=&size=` (permission `events:read`) answers `{ items: [{ type, description, group, source, audience, schema?, sample?, local?, triggers?, publishable?, custom? }], total }`, sorted by type; `q` matches the type and the description, case-insensitively.
- `events catalog [--q text] [--page n] [--size n] [--json]` lists it in the terminal (`events:read`).
- `events publish <type> [--data <json>]` publishes an event with source `manual`, so it can be told from a real one (`events:publish`); who receives it is the declaration's audience.

The core and the jobs, users, audit, admin, messaging, reports, flows (`flow:created`, `flow:updated`, `flow:deleted`, `flow:published`, `flow:enabled`, `flow:disabled`, `flow:run-started`, `flow:run-waiting`, `flow:run-completed`, `flow:run-failed`, `flow:run-cancelled`, `flow:source-error`), docker and databases plugins declare their events;
`reports.schedules.changed` and `session-kicked` are internal and stay undeclared.

`user:updated` covers profile, password, enabled/disabled and group membership changes; `session:closed` covers
sign-out, expiry and kicks. The control messages `connected`, `disconnect` and `session-kicked` are unchanged.
`eventSocketManager.broadcastMessage(msg)` (deprecated) publishes the raw message through the bus: its type must be declared, else it is internal and reaches no socket.

### Run commands and HTTP calls from a plugin

A plugin that acts for a user (a flow, a scheduled job) runs terminal commands and makes HTTP calls through two
actions in `@qodalis/server-abstractions`, so the permission and network rules are the server's, not its own.

```typescript
import { COMMANDS_EXECUTOR_SERVICE, CliPluginCommandExecutor, runCommandAction, runHttpAction, QdActionError } from '@qodalis/server-abstractions';

const executor = context.services.get(COMMANDS_EXECUTOR_SERVICE) as CliPluginCommandExecutor; // 'commands.executor'

// Commands, as a caller: refused without their permissions (exit code 1, text `permission_denied: a:b, c:d`)
const { exitCode, outputs, text } = await runCommandAction({ executor }, { commands: ['echo hi', 'jobs list --json'], continueOnError: false }, caller, signal);

// HTTP, SSRF-guarded
try {
    const { status, headers, body, truncated } = await runHttpAction({}, { method: 'POST', url: 'https://api.example.com/x', body: { a: 1 }, allowedHosts: ['*.example.com'], idempotencyKey: 'run1:step:0', expectStatus: ['2xx', 404], timeoutMs: 10_000 }, signal);
} catch (err) {
    if (err instanceof QdActionError) console.log(err.code, err.message, err.output); // http_blocked | http_status | http_error
}
```

- `commands.executor` (`execute(raw, caller, signal)`, `requiredPermissions(raw)`, `text(response)`) is present before any plugin mounts. It parses the line like the terminal, needs `commands:execute` plus the permissions of the command's processors (`missingPermissions(required, granted)` is the server's matcher: trailing `*`, renamed permissions), runs the command with the caller as `getQdCaller()`, honours disabled processors, and publishes `command:executed`. An unknown command answers exit code 1.
- The line is parsed like the terminal does: the leading words that name sub-commands are the chain (a sub-command's name after a flag is a positional); a flag is read by the `parameters` of the chain's processors, by name or alias. A **boolean** flag never takes the next word (`jobs rm --yes nightly` keeps `nightly` as the positional; `--yes=false` sets `false`); any other flag takes the next word unless it starts another flag (`-5` is a value), else it is `true`; `--` ends the flags. Values stay strings.
- `runCommandAction` runs the lines in order and stops at the first non-zero exit code unless `continueOnError`; `exitCode` is the first non-zero one, `outputs` and `text` (joined with a newline) are those of every command that ran.
- `runHttpAction`: `method` defaults to `GET`; no `body` (or `null`) sends none, a string is sent as is, any other value as JSON (`Content-Type: application/json` unless `headers` set one); `idempotencyKey` is sent as `Idempotency-Key`. Only `http` and `https`; every address the name resolves to is checked (no loopback, private or link-local), redirects are not followed (a 3xx is the answer), and `allowedHosts`, when not empty, must match the host (`*.example.com` matches `sub.example.com`, not `example.com`). The answer has lower-case `headers`, a `body` parsed from JSON when the content type says so (else text) and at most 256 KB of it (`truncated: true` beyond). `expectStatus` (default `["2xx"]`) lists codes or classes, as strings or numbers; another status is `http_status` and the answer is the error's `output`. `http_blocked` is a refused target, `http_error` a network failure or a timeout (`timeoutMs`, default 30000).
- `guardedFetch` (the guarded client the messaging webhooks use) lives in the abstractions now; `plugins/messaging/safe-http.ts` re-exports it.

### File storage

```typescript
import { OsFileStorageProvider } from '@qodalis/server-plugin-filesystem';

createQdServer({
    configure: (builder) =>
        builder.setFileStorageProvider(new OsFileStorageProvider({ allowedPaths: ['/srv/share'] }), {
            maxUploadBytes: 500 * 1024 * 1024, // default 100 MiB, one file per upload
        }),
});
```

Other providers: `InMemoryFileStorageProvider`, `JsonFileStorageProvider({ filePath })`, `SqliteFileStorageProvider({ dbPath })`, `S3FileStorageProvider({ bucket, region, prefix, credentials })`. Implement `IFileStorageProvider` for your own backend. To mount the router yourself, use `createFilesystemRouter(provider, { maxUploadBytes })`.

### Data explorer

```typescript
import { SqlDataExplorerProvider } from '@qodalis/server-plugin-data-explorer-sql';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/server-abstractions';

builder.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: './data.db' }), {
    name: 'app-db',
    description: 'Application database',
    language: DataExplorerLanguage.Sql,
    defaultOutputFormat: DataExplorerOutputFormat.Table,
    timeout: 30000,
    maxRows: 1000,
});
```

The same provider class can be registered several times under different names. Implement `IDataExplorerProvider` for other sources.

Sources are **read-only by default**: set `readOnly: false` on a source that must write. Per source you can also require permissions (`requiredPermissions`), limit the tables, collections or keys it shows (`allowedObjects`), mask or drop columns (`maskColumns`, `dropColumns`), limit queries per user (`rateLimit`) and gate exports (`exportPermissions`). Every query is written to the audit log as `data_query` unless `audit: false`. See the [data explorer README](plugins/data-explorer/README.md#read-only-sources).

## Cache

The server has one cache (`createQdServer().cache`, the plugin service `cache`; a plugin gets `context.cache`, already the namespace of its
id). Values are JSON (serialized on write, parsed on every read, so two readers never share an object); a key is 1 to 512 characters
without control characters and its **namespace** is the text before the first `:` (`default` without one).

```ts
const cache = context.cache;                       // keys are "<plugin id>:..." underneath
await cache.set('rates:EUR', rates, { ttl: 600, tags: ['rates'] });
const hit = await cache.get<Rates>('rates:EUR');   // undefined: not there (null is a value)
const value = await cache.getOrCreate('rates:EUR', () => fetchRates(), { ttl: 600, staleWhileRevalidate: 60 });
await cache.deleteByTag('rates');                  // also deleteByPrefix('rates:'), delete(key)
cache.invalidateOn('rates:*', (event) => ['rates']);   // tags to delete when a (broadcast) event arrives
```

Options: `ttl` (seconds, default `QD_CACHE_DEFAULT_TTL`; 0 or less: not stored), `slidingTtl` (each read moves the expiry, never beyond `ttl`
from the write), `tags` (at most 16), `staleWhileRevalidate`. `getOrCreate` runs the factory once for concurrent callers (single flight; a
shared backend adds a lock of at most 10 seconds), a throwing factory caches nothing, and inside the stale window callers get the old value
while one refresh runs. More than 16 tags makes `set` throw (nothing is cut). A factory that has not settled after `factoryTimeout` (seconds, default 30) fails its callers with a timeout error and frees the key; every caller of one flight gets its own copy of the value; a failed stale-while-revalidate refresh is not tried again for 30 seconds. An entry over 1 MB is not stored (counter `rejected`). A failing store makes the cache answer "not there" and
reports the service `cache` failing. Counters per namespace (hits, misses, sets, evictions, rejected, factory count and time) are per process.

**The rule for a plugin author.** Anything kept only to avoid recomputing or refetching a value that can be written as JSON goes through
`context.cache` (or `context.cache.local` when the value is about this machine), with `getOrCreate`, a TTL and tags, and is invalidated with
`invalidateOn(<the change event>)`, never by a local delete alone. What stays in the process: live handles and clients, secrets, synchronous hot paths
(compiled flow graphs, expression caches), state that is not derived from anything (trigger indexes, lockouts, rate limits), durable fallbacks (a last good
file) and everything inside the events machinery (transports, the bus, the subscribers list, event numbers): **the events code never uses the cache**, because
the cache's invalidation travels over events.

**Several copies.** An explicit `delete`, `deleteByTag`, `deleteByPrefix` or clear of a store that is not shared (memory), on an event transport the copies
share (database or RabbitMQ), is announced as the internal event `cache:invalidated` (`{ origin, namespace, keys? | tags? | prefixes? | all }`, at most 100
keys an event, more become `all` for the namespace; declared by the core, never in the history, no flow triggers) and every other copy applies it to its own
store; a copy ignores its own, and an apply is never announced again. The Plugin store's `refresh=1` and the data explorer's refresh therefore clear every copy.
With the Redis store nothing is announced by the service (the store is shared; the two-level mode announces its memory in front with the same event), and
`invalidateOn` is unchanged. With the memory events transport there is nothing to tell.

**Caches kept in the process register** (contract 35.4). A plugin that keeps something in its own memory (compiled code, parsed text, a few seconds of rows) makes it visible with
`cache.registerLocal({ name, title, stats: () => ({ entries, bytes?, hits?, misses? }), clear?: () => void })` (`name` is `<plugin>.<what>`, one per name; it returns the function that
unregisters it, and the host drops a plugin's registrations when it stops). `GET /cache/stats` lists them in `stores` with `kind: "registered"`, `title`, `plugin`, `canClear` (and
`unavailable: true` with zeros when `stats()` throws), never keys or values; they are this copy's numbers and cannot be chosen with `?store=`. One with a `clear` is emptied with
`POST /cache/clear { "registered": "<name>" }` (answers `{ cleared: true, copy, deleted }`: `copy` is the name this copy's heartbeats use, `deleted` the entries it held less the ones it holds; the cache is cleared on this copy only) or `cache clear --registered <name> --yes`; both need `cache:manage`,
are audited (`cache.clear`, "registered <name> (this copy only)") and touch this copy only. `cache stats` prints them under "Kept in this process". Registered by the server's own
plugins: `flows.compiled-graphs`, `flows.expressions`, `events-database.groups` (stats only: the plugin passes the function, the events code never calls the cache) and `docker.folder-checks`.

**Stores.** The default is memory (bounded, least recently used out first). The `cache-redis` plugin
([`@qodalis/server-plugin-cache-redis`](plugins/cache-redis/README.md)) keeps the cache in Redis (`redis`) or in Redis with a small memory
in front that the other copies empty through the event `cache:invalidated` (`hybrid`, the default mode; use a shared event transport with
several copies). One store plugin only: a second one fails the mount, and `builder.setCacheStore(store)` is the same from code.

**HTTP.** `qdEtag`, `qdWeakEtag`, `qdNotModified`, `qdSendCached` and `QdCacheControl` (abstractions) answer ETag, `Last-Modified`,
`Cache-Control` and 304s; the Console's static files, the flows and jobs schema routes and the content public API use them.
`qdResponseCache({ cache, ttl, tags })` stores whole GET answers (key `http:GET:<path>?<sorted query>|<vary values>`, `Accept-Language`
varies) and never stores or serves a request with `Authorization`, `Cookie`, `X-Api-Key` or a signed-in caller, nor an answer that is not a
200, sets a cookie, is `private`, `no-store` or `no-cache`, or is over the size limit; it answers `X-Cache: HIT` or `MISS`, `Age` and 304s.
The content public endpoints use it (tag `content:articles`, dropped by every change to content), and a public API route can opt in with
`api.cached({ ttl, tags?, shared? })` placed after every guard of the route, or with `guard(permission, { cache })` on a route's last guard (a guard that runs after it stops the cache from storing; a request without a token id is never cached; options `{ ttl, tags?, shared? }`: a caller's own token is allowed there, a cookie is not; by default the entry is the token's own, `shared: true` is the host stating the answer does not depend on who asks).

**Plugin identity is not a boundary against a hostile plugin.** The server stamps what a plugin publishes with the package the loader loaded, gives it its own cache namespace
(`users` and `http` are refused to every other plugin), hands it a read-only event catalog and an outbox handle stamped with its package, and never hands it the root
cache or `cache.local` through the `cache` service. That stops mistakes and plugins that follow the rules. It does not stop code that runs in the server's own process
and chooses to reach for the host's objects: install only plugins you trust. Also: every deployment has an id (`default` without the option), so the Redis prefix is always `qd:cache:<id>:` and
the RabbitMQ exchange `qd.events.<id>`: one deployment's prefix is never the start of another's.

**Stores.** The server holds up to three caches, and `GET /cache/stats` lists them in `stores` (a server without this field is older than this feature):
`main` (the mounted store: memory, Redis or the two-level mode), `memory` (two-level mode only: this copy's memory in front of Redis) and `local`. Each has
`{ id, kind: memory|redis|distributed, shared, lists, entries, bytes, maxEntries, maxBytes, hits, misses, evictions }`. `/cache/stats`, `/cache/keys`,
`/cache/entry`, `/cache/clear` and the `cache` command take `store` (`--store`; default `main`; an unknown one is 400 `unknown_store`) and do the same for
each: namespaces, keys with filter and paging, an entry, delete, clear by namespace, tag, prefix or everything. Clearing `memory` or `local` acts on this
copy only; clearing `main` in two-level mode clears Redis and every copy drops its memory level. A **private** entry's value is never shown in any store:
every entry of the `users` namespace (principals) and every per-token answer answers `{ private: true, size }`.

**`cache.local`** is a second cache every server has: always this process's memory, whatever store is mounted (5,000 entries, 16 MB), listed and managed
like every store (the API, the command and the Console take `store=local`; see **Stores** below). What must not come from a shared store lives there.
A value read before an invalidation is not stored after it (every cache counts deletes per namespace; `getOrCreate` checks).

**First users.** The users plugin keeps who a session or API token is and what they may do **on `cache.local`**, never in Redis (a Redis several
deployments share, or that someone can write to, must not be able to sign a caller in): `users:principal:<token hash>` holds what request handlers have always received (the user with its public fields, effective permissions, the session or token row), never a password hash, a token hash or a secret, so a cached request looks the same to host code; setting
`principalCacheSeconds` (0 to 60, default 10, 0 turns it off; with several copies and the memory event transport another copy keeps honouring
a kicked session, a deleted token or a removed permission for up to that long, with a shared transport until the event arrives) and writes a session's last activity once a minute at most; the Plugin store's lists
and details (`admin:marketplace:*`, 300 seconds, `?refresh=1` asks the store again, honoured at most once every 10 seconds for each list or detail); a data source's schema (`data-explorer:schema:<source>`,
600 seconds, the key holds a hash of the source's allowed objects and dropped columns, `?refresh=1` on `GET /data-explorer/schema` at most once every 10 seconds per source); the weather answers (10 minutes); the last update check (`admin:updates`, twice the check interval: one copy checks and the others read, `<dataDir>/updates.json` stays as the cold start); `GET /flows/stats` (`flows:stats:<range>`, 10 seconds, tag `flows:stats`); and, on `cache.local` because they are about this machine, the attention list (`attention:items`, 30 seconds) and the docker compose-version check (`docker:compose-check:*`, 60 seconds). A change that ends or alters an access
(a kicked or signed-out session, a deleted token, a changed user, group, password or permission) drops the cached principals at once on
the copy that made it, through the stores themselves, and on the other copies through the `user:*`, `group:*`, `session:*` and `token:*`
events; the cache time bounds anything an event cannot reach (a store written to behind the plugin's back).

| Route (`/api/v1/qd/cache`) | Permission | Answer |
|---|---|---|
| `GET /stats` | `cache:read` | backend, shared, lists, entries, bytes, limits, `defaultTtl`, counters per namespace, `announceFailures` (deletes this copy could not announce to the others; each is also warned about, once a minute) |
| `GET /keys?namespace&q&page&size` | `cache:read` | `{ items: [{ key, bytes, expiresAt, tags }], total }` sorted by key |
| `GET /entry?key` | `cache:manage` | the entry with its value (cut at 4,096 characters, `truncated`); a private entry answers `{ key, private: true, size, expiresAt, tags }` and no value |
| `POST /clear` `{ key }` or `{ tag }` or `{ namespace }` or `{ all: true }` | `cache:manage` | `{ deleted }`; audited as `cache.clear` |

**Private namespaces.** `cache.namespace('vault', { private: true })` declares a namespace (and every namespace inside it) private: the Cache page, `GET /cache/entry` and `cache get` show its
entries' key, size, expiry and tags, never the value. The flows plugin keeps the results of cached steps in the private namespace `flows.steps` and the key their entry names are keyed with in `flows.steps-key` (clearing it is harmless: a new key is made and the earlier results are never hit). The value is stored as it was
produced (a masked value would break the steps that use it): with a Redis store it is at rest there like any cached answer, so keep that Redis where only the server can reach it.

Commands: `cache stats`, `cache keys [--namespace] [--q]`, `cache get <key>`, `cache clear --key|--tag|--namespace|--all --yes`.

## Security

When the users plugin is mounted (`mountPlugin(usersPlugin)`, or passed as `auth`), every `/api/...` route and WebSocket requires a session or an API token; login, version discovery and capabilities stay public.

| Surface | Permission |
|---|---|
| `GET /commands`, `/commands/stats` | authenticated |
| `POST /execute`, `/execute/stream` | `commands:execute` plus the processor's `requiredPermissions` |
| `POST /api/qd/mcp` | `commands:execute` (each tool then checks its own) |
| fs `ls` / `cat` / `stat` / `download` | `files:read` |
| fs `upload` / `mkdir` / `rm` | `files:write` |
| data explorer | `data:query` plus the source's `requiredPermissions`; shared saved queries also `data:manage` |
| jobs read / manage / edit definitions | `jobs:read` / `jobs:manage` / `jobs:edit` (writing a definition at runtime) |
| events / logs / shell WebSocket | authenticated / `logs:read` / `shell:execute` |
| the Qodalis Console (admin API) | `admin:access` |

WebSockets authenticate with a single-use ticket from `POST /api/v1/qd/sessions/ws-ticket` (`?ticket=<ticket>`). Sockets bound to a session close with 4401 `session ended` on logout, expiry, kick, or when the user is disabled or deleted. Details: [users plugin README](plugins/users/README.md).

### Installs and config changes need sign-in

On a server no auth provider protects (no users plugin, or `protectServer` off), commands run without a caller. Such an anonymous caller is refused what installs code or changes the server's configuration, through `POST /execute`, `/execute/stream` and the MCP endpoint alike:

| Permission | Commands and tools |
|---|---|
| `plugins:install` | `admin plugins install|update|remove` (and `admin updates`) |
| `console:install` | `admin console install|update|remove` (with `--config`) |
| `config:write` | `config set|reset`, the `config_set` MCP tool |
| `server:restart` | `admin restart`, `POST /api/v1/qd/server/restart` |

The answer is `sign-in required: protect the server (users plugin) or set allowAnonymousAdmin: true (<permissions>)`. Reads stay open (`config list|get`, `config_list`, `config_get`, `admin plugins search|info|installed|show`, `admin console search|info|config`, `admin updates`), secrets stay masked. A server nobody else can reach (local development) may opt in with `createQdServer({ allowAnonymousAdmin: true })`; it logs a startup WARNING. `restart.allowAnonymous` still allows restarting alone. The admin plugin's own routes are not affected: its Console signs in.

### Remote shell

The PTY shell gives OS-level access, so it is off unless `enableShell: true`, and then exactly one access mode applies:

| Mode (`shellAuth`) | When | Client must |
|---|---|---|
| `users` | users plugin mounted | connect with a WS ticket of a session holding `shell:execute` |
| `token` | `shell.token` set | send `Authorization: Bearer <token>` (or the `_header_Authorization` query parameter), or connect with `?ticket=` from `POST /api/v1/qd/sessions/ws-ticket` (bearer = the shell token) |
| `custom` | `shell.authorize` set | pass `authorize(request, { url, remoteAddress, mode })` |
| `anonymous` | `shell.allowAnonymous: true` | nothing (a startup warning is logged) |
| `locked` | none of the above | connections are closed with 4401 |

The users plugin wins when mounted; otherwise `token`, then `custom`, then `anonymous`. Every configured check among `token` and `authorize` must pass. Tokens are compared in constant time and never logged.

**Qodalis CLI 3.0 and later:** the web terminal never copies the `Authorization` header into a WebSocket URL. From server 3.5.0 a `token`-mode server answers `POST /api/v1/qd/sessions/ws-ticket` (bearer = the shell token) with a single-use ticket valid for 30 seconds (`201 {"ticket", "expiresIn": 30}`, kept in memory, at most 10,000 outstanding, `503` beyond that), and the web terminal 3.0+ uses it by itself when the token is in the server entry's `headers`, so the token is never in a URL. An older server (3.0 to 3.4) still needs the users plugin or a `getWebSocketParams` that returns `{ _header_Authorization: 'Bearer <token>' }` (serve over TLS). Clients that set headers themselves are not affected.

```typescript
createQdServer({
    enableShell: true,
    shell: { token: process.env.QD_SHELL_TOKEN },
});
```

| `shell` option | Default | Description |
|---|---|---|
| `token`, `authorize`, `allowAnonymous` | none | Access mode (see above) |
| `maxSessionsPerUser` | `3` | Per user (users mode) or per remote address |
| `maxSessions` | `20` | Total concurrent shells |
| `idleTimeoutMs` | 15 min | Close after no stdin (`0` = off) |
| `maxDurationMs` | none | Absolute session limit |
| `sessionCheckIntervalMs` | `30000` | Users-mode re-check (max 60000); also re-checks events/logs sockets opened through an external auth adapter, whether or not the shell is enabled |
| `cwd`, `shell` | home dir, detected | Working directory and shell binary |
| `env` | `{}` | `{ allow: string[], set: Record<string, string> }` |

- The shell does not inherit the server environment: it gets `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `COLUMNS`, `LINES`, `SHELL`, plus `env.allow` and `env.set`.
- A shell bound to a users session closes with 4401 when the session ends or `shell:execute` is removed; opens and closes are audited as `shell_opened` / `shell_closed`, never with the command text.
- When a shell ends, its whole process tree is killed (SIGHUP, SIGTERM, then SIGKILL after 1 s): process group, descendants, Linux session, and every process carrying the shell's `QD_SHELL_ID` marker. On Windows only the shell process is killed. Run the server in a container if every process must be contained.

| Close code | Reason |
|---|---|
| 4401 | login required, session ended, or shell access not configured |
| 4403 | forbidden (wrong token, `authorize` false, missing `shell:execute`, password change required) |
| 4404 | shell disabled |
| 4408 | shell timed out |
| 4429 | too many shell sessions |
| 1001 | server shutdown |

## Use with your app's sign-in

When your application already signs users in (cookies, JWT, an identity provider), the users plugin can take its users from your app instead of its own logins. The browser terminal, the MCP endpoint and the Qodalis Console then all use your session.

```typescript
import express from 'express';
import http from 'http';
import { createQdServer } from '@qodalis/server-node';
import { QdUsersBuilder } from '@qodalis/server-plugin-users';
import { QdAdminBuilder } from '@qodalis/server-plugin-admin';

// Your app's origin: the browser terminal and the Console call the API and open sockets from it
const cli = createQdServer({ allowedOrigins: ['https://app.example.com'] });
const { registry, builder, eventSocketManager, logSocketManager, eventBus } = cli;

const usersPlugin = new QdUsersBuilder()
    // Runs on every CLI request and WebSocket ticket, and again on open sockets (see below)
    .setAuthAdapter(async (req) => {
        const principal = (req as any).user; // set by your auth middleware below
        if (!principal) return null;
        const account = await accounts.findById(principal.sub);
        if (!account) return null;
        return {
            user: { id: account.id, name: account.email, email: account.email, groups: [], disabled: account.disabled, createdAt: 0, updatedAt: 0 },
            permissions: account.qdPermissions, // e.g. ['commands:execute', 'logs:read']
            isAdmin: account.isAdmin,
        };
    })
    // Your app owns accounts and roles: the CLI's user and group endpoints answer 501
    .setReadOnlyUsers()
    .setReadOnlyGroups()
    .build(eventBus);

const adminPlugin = new QdAdminBuilder()
    .setAuthProvider(usersPlugin.serverAuth)
    .setSignInUrl('https://app.example.com/sign-in')
    .build({ registry, eventSocketManager, builder, eventBus });

cli.mountPlugin(adminPlugin);
cli.mountPlugin(usersPlugin); // protects every CLI route and socket

const app = express();
app.use(cookieParser());
app.use(authenticate);   // your sign-in: sets req.user, and lets anonymous requests through
app.use(cli.app);        // after your authentication: the CLI routes, its auth gate and the Console

const server = http.createServer(app);
eventSocketManager.attach(server);
logSocketManager.attach(server);
server.listen(8047);
```

The order matters: `createQdServer()` installs its auth gate inside `cli.app`, so your authentication must run before `cli.app` is reached. Mount `cli.app` under your own app (as above) rather than adding your middleware to `cli.app` with `cli.app.use(...)`, which would run after the gate. WebSocket upgrades never pass through Express middleware; they authenticate with tickets (below).

- **The adapter** (`setAuthAdapter`) returns the user for a request, or `null` when it is not signed in. It can be async, so it can load the account, its roles and its disabled state from your database. A user returned with `disabled: true` is refused (401 `account disabled`).
- **Permissions:** a command's `requiredPermissions` are checked against the user's permissions: those in the result's `permissions`, those of the groups the user is in (`user.groups`, from the group store), and every permission when `isAdmin` is set. Running commands needs `commands:execute`, the logs stream needs `logs:read`.
- **WebSockets:** the browser cannot send headers on a WebSocket, so clients first get a single-use ticket (`POST /api/v1/qd/sessions/ws-ticket` with your session) and connect with `?ticket=`; the web CLI does this by itself. Open sockets are checked again through the adapter, on the ticket request (so `req.user` is set as above), every `shell.sessionCheckIntervalMs` (30 s by default, at most 60 s) and closed with `4401` when the user is gone, disabled, or lost the socket's permission.
- **Read-only stores:** with `setReadOnlyUsers()` / `setReadOnlyGroups()` the CLI's create, update and delete endpoints answer `501` instead of writing; the session response carries `usersReadOnly` / `groupsReadOnly` so clients can hide those commands.
- **Qodalis Console:** with `setAuthProvider(usersPlugin.serverAuth)` and an external adapter the Console signs in through your app: `GET /api/v1/qd/auth/mode` answers `external` with the `setSignInUrl` URL, its own username/password form is off, and your app opens it as `/qd/admin/#token=<your bearer token>` (a URL fragment, never sent to servers or logs). See [plugins/admin/README.md](plugins/admin/README.md#sign-in-with-the-host-apps-session).

Details: [plugins/users/README.md](plugins/users/README.md#external-auth-adapter).

### The caller in your own code (`getQdCaller`)

Code that a CLI request runs (a processor and the services it calls) reads the authenticated caller with
`getQdCaller()`: `{ userId, userName, permissions, sessionId?, tokenId? }`, the identity your sign-in adapter or
the users plugin established, whether it came from a session, an API token (`tokenId` set, e.g. a terminal linked
with `server add`) or your adapter. It is undefined outside an authenticated CLI request (an unprotected server, a
background job). A command's `requiredPermissions` are checked against the caller's permissions before it runs.

```ts
import { getQdCaller } from '@qodalis/server-node';

class MyCommand extends CliCommandProcessor {
    async handleAsync() {
        const caller = getQdCaller();
        if (!caller) return 'not signed in';
        return `hello ${caller.userName}`;
    }
}
```

## Permission catalog and host tokens

The server keeps a catalog of the permissions it knows: `{ name, description, group, surface }`, `surface` being `cli` (the CLI's routes) or `host` (your application's routes). Core registers the permissions its route policy and commands check (`commands:execute`, `shell:execute`, `http:request`, `files:read`, `files:write`, `data:query`, `jobs:read`, `jobs:manage`, `logs:read`, `admin:access`, `audit:read`, `audit:clear`, `events:read`, `events:publish`), the users plugin its 12 when mounted, and you add the permissions your own routes check:

```typescript
const cli = createQdServer({
    configure: (builder) =>
        builder.addPermissions([
            { name: 'rates:read', description: 'Official exchange rates', group: 'Rates' },
            { name: 'banks:read', description: 'Banks and their buy and sell rates', group: 'Rates' },
        ]), // surface 'host' by default; a plugin passes 'cli' as the second argument
});
```

- Names are concrete `resource:action` permissions (lower case, one `:`, no `*`), descriptions one line of 1-200 characters, groups 1-64 characters. An invalid entry throws `invalid permission entry: <name>`; a name already registered (case-insensitive, including one the users plugin owns) throws `permission already registered: <name>` and fails startup. Register at startup only.
- `builder.permissions.all()` lists every `cli` entry in registration order (core, then plugins), then every `host` entry. The users plugin serves it at `GET /api/v1/qd/permissions`: the entries the caller holds, or all of them with `?all=true` and `users:read`. The Console and the web CLI's `token` command build their permission pickers from it.
- The catalog is for choosing, not for validation: CLI tokens, groups and commands keep accepting any permission string.

**Host tokens.** API tokens have an `audience`: `cli` (the default, as before) or `host`. Only your code creates `host` tokens, through `usersPlugin.apiTokens.create(userId, { name, audience: 'host', permissions: ['rates:read'] })`, with `host` catalog entries the user holds. A host token is refused with `403 { "error": "forbidden: host tokens cannot use CLI routes" }` on every CLI route (core's, the MCP endpoint, and every plugin mounted with `mountPlugin`; public routes such as version discovery, capabilities, sign-in and the terminal link are not checked), whether or not the server is protected, and on the sockets: the events and logs sockets answer 403 at the upgrade, the shell closes with 4403 and the same text. It is accepted only by `usersPlugin.requireAuth()`, `usersPlugin.requirePermission(...)` and `usersPlugin.requireHostToken(...)` (which refuses everything but host tokens) on your routes, under `/api` too, and by the [public-api plugin](plugins/public-api/README.md)'s guard, which adds per-account quotas and usage. A host route under `/api` without a guard is reached without an identity and with `req.qdHostToken === true`, so guard the routes that serve host tokens. Details, the manager's rules and error texts: [users plugin README](plugins/users/README.md#host-tokens-userspluginapitokens).

## MCP endpoint

`POST {basePath}/mcp` (default `/api/qd/mcp`) exposes the server to AI clients such as Claude Code over the [Model Context Protocol](https://modelcontextprotocol.io): stateless Streamable HTTP with JSON responses, methods `initialize`, `ping`, `tools/list`, `tools/call`. It is off by default.

```typescript
const { mcp } = createQdServer({
    mcp: {
        tools: ['weather_*', 'echo'],     // allow-list (trailing * = prefix); default: every tool
        exclude: ['fs_delete'],           // deny-list applied after `tools`
        token: process.env.MCP_TOKEN,     // only without an auth provider: required bearer token
        instructions: 'Each tool runs one command of this server.',
    },
});
```

| Server setup | Access |
|---|---|
| users plugin mounted | session or API token (`qd_pat_...`) holding `commands:execute`; tools are filtered by the caller's permissions |
| no auth provider, `mcp.token` set | `Authorization: Bearer <token>` |
| no auth provider, no token | open, like `/execute` |

| Tools | Available when | Permission |
|---|---|---|
| `server_info` | always | none |
| one tool per command (`weather`, `weather_current`, ...) | always | `commands:execute` plus `requiredPermissions` |
| `fs_list`, `fs_stat`, `fs_read` / `fs_write`, `fs_mkdir`, `fs_delete` | file storage configured | `files:read` / `files:write` |
| `data_sources`, `data_schema`, `data_query`, `data_objects`, `data_describe`, `data_browse`, `data_count`, `data_explain`, `data_relations`, `data_access`, `data_cancel`, `data_export`, and (when saved queries are kept) `data_saved_list`, `data_saved_get`, `data_saved_create`, `data_saved_update`, `data_saved_delete`, `data_saved_run` | data sources registered | `data:query` (a statement that changes data runs only with the `confirmationToken` of its first answer; see the [data explorer README](plugins/data-explorer/README.md#mcp-tools)) |
| `jobs_list`, `jobs_get`, `jobs_history` / `jobs_trigger`, `jobs_pause`, `jobs_resume`, `jobs_stop`, `jobs_cancel`, `jobs_delete_runs` | jobs plugin mounted | `jobs:read` / `jobs:manage` |
| `config_list`, `config_get` / `config_set` | always (the `config` command is served by them, not as command tools) | `config:read` / `config:write` |

`readOnly: true` lists and accepts only tools annotated `readOnlyHint: true` (like the MCP client's `QD_READ_ONLY`):
`config_set`, `fs_write` and command tools are then refused with `Tool <name> is not available: the MCP endpoint is
read-only`. The allow-list, deny-list, instructions and `readOnly` can change at runtime through the `mcp` config
provider.

### Tool classes, previews and blocks

Every tool has a **class**: `read` (changes nothing), `change` or `destructive` (deletes or cannot be undone). The class comes from the tool's own
`classify(args, context)` function when it has one, else from the annotations: `destructiveHint` is `destructive`, `readOnlyHint` is `read`, anything
else is `change`. A command is `change` unless its processor sets `readOnly` (lists, gets, searches, status) or `destructive` (a processor cannot set
both; a sub-command inherits its parent's mark unless it sets its own). The commands tool provider turns the marks into `readOnlyHint` and
`destructiveHint`. The MCP endpoint does not use the class itself (it keeps the annotations and `readOnly` above); the AI assistant uses it to decide what
asks for the person's approval. A tool whose class depends on its arguments sets `classify`: `data_query` answers per statement (a read for a `SELECT` or
a read-only source, `change` for a write, `destructive` for a `DROP`, a `DELETE` without a `WHERE` or several statements at once).

A tool may also set `preview(args, context)`: a dry run that changes nothing and answers `{ blocks }`, output v2 blocks (text, table, key-value, code,
diff, callout). It is shown to the person in an approval card (the flows, reports, jobs, messaging, config and plugin tools have one). **A preview is for
the person only: it is never sent to the model.**

`McpToolResult` carries an optional `blocks`, the output v2 blocks behind `text`. The commands provider fills it; the MCP endpoint ignores it, so what a
client receives is unchanged.

The shell has tools too (`shell_run`, `shell_start`, `shell_read`, `shell_stop`, permission `shell:execute`; `shell_run` takes an optional
`timeoutSeconds`, default 60 seconds, capped by the shell's `maxDurationMs`). They exist when `enableShell` is on in the `users` or `anonymous` access
mode, and the MCP endpoint hides them unless `mcp.shell` is `true` (default `false`). The tool service the AI assistant uses has them whenever the shell
allows them.

Command tools run through the same executor as `/execute`; outputs are rendered as text, `isError` is `exitCode != 0`. Add your own tools with `mcp.addProvider(provider)`, `builder.addMcpToolProvider(provider)` or a plugin's `mcpProviders` (use `mcpObjectSchema` to build the input schema). An `Origin` header, when present, must be allowed or same-origin.

Connect Claude Code (with the users plugin, create a token with `token create claude` in the web CLI or `POST /api/v1/qd/tokens`):

```bash
# directly over HTTP
claude mcp add --transport http qd http://localhost:8047/api/qd/mcp --header "Authorization: Bearer <token>"

# or through the @qodalis/mcp-cli bridge
claude mcp add qd -e QD_URL=http://localhost:8047 -e QD_TOKEN=<token> -- npx -y @qodalis/mcp-cli
```

| Symptom | Fix |
|---|---|
| `401` | Missing, wrong, expired or revoked token; without the users plugin check `mcp.token` |
| `403 forbidden: origin not allowed` | Add the client's origin to `allowedOrigins` (Claude Code sends none) |
| `403 forbidden: missing permission commands:execute` | Grant it to one of the user's groups or the token's scope |
| `404` | MCP is not enabled or the URL is not `{basePath}/mcp` |
| `405` | Only `POST` is accepted |
| Tool missing from `tools/list` | Missing permission, filtered by `tools`/`exclude`, or the feature is not enabled |

## Config providers

The server's configuration is read and changed through **config providers** that the server, its plugins and the
host application register: the Qodalis Console's Config page, the `config` command and the `config_*` MCP tools all
show what they return. The .NET and Python servers implement the same contract and JSON
(qodalis-console#61).

A provider has sections; a section has entries (settings). A provider is read-only unless it also implements the
writer; each entry says whether it can change (`mutable`) and whether a change needs a restart. Writable settings are
kept in a **config store** and applied again at startup. Every provider may have its own store, some in the app's
JSON settings file, some in a database, some in Redis; the others use the default store (in memory unless set).

### The contract

In `@qodalis/server-abstractions` (re-exported by the server):

```typescript
type QdConfigEntryType = 'string' | 'number' | 'boolean' | 'string[]' | 'enum' | 'secret' | 'json' | 'duration' | 'url';
type QdConfigSource = 'default' | 'file' | 'environment' | 'database' | 'runtime';

interface QdConfigEntry {
    key: string;
    label?: string;              // default: key
    description?: string;
    type: QdConfigEntryType;
    value?: QdConfigValue;      // JSON; a duration is a string such as '30m'
    default?: QdConfigValue;
    source?: QdConfigSource;    // default 'default'
    mutable?: boolean;
    requiresRestart?: boolean;
    sensitive?: boolean;         // every 'secret' is sensitive: its value is never returned
    isSet?: boolean;             // a sensitive entry whose value the provider leaves out
    validation?: { min?: number; max?: number; pattern?: string; options?: string[]; required?: boolean };
    editor?: string;             // a hint for a richer input: 'tags', 'origins', 'textarea', 'cron', 'code', ...
}

interface QdConfigSection {
    id: string;
    title?: string;
    description?: string;
    entries: QdConfigEntry[];
    version?: string;            // writable sections: a change against an older version gets 409
    allowCustomKeys?: boolean;   // free key/value section (the custom provider)
}

interface IQdConfigProvider {
    readonly id: string;                    // lower case: letters, digits, _ and -
    readonly title: string;
    readonly description?: string;
    readonly order?: number;                // default 100
    readonly requiredPermission?: string;   // needed besides config:read / config:write
    getSections(context: QdConfigContext): QdConfigSection[] | Promise<QdConfigSection[]>;
}

interface IQdConfigWriter {               // optional, on the same object
    validate(sectionId: string, changes: Record<string, QdConfigValue>, context: QdConfigContext): QdConfigErrors | Promise<QdConfigErrors>;
    update(sectionId: string, changes: Record<string, QdConfigValue>, expectedVersion: string | undefined,
           context: QdConfigContext): Promise<{ applied: string[]; requiresRestart: boolean; version: string }>;
}

interface QdConfigContext {
    caller?: { userId?: string; userName?: string; permissions?: readonly string[] };
    hasPermission(permission: string): boolean;   // always true on a server without authentication
    via?: 'api' | 'terminal' | 'mcp';
}

type QdConfigErrors = Record<string, string>;   // key -> message
```

`null` in `changes` resets a setting to its default (clears a secret, removes a free key). Before calling the
writer the server checks the permissions, that each key exists (or the section allows custom keys) and is mutable,
and the value's type and rules; then the writer's `validate`, then `update`. A writer throws
`QdConfigConflictError(currentVersion)` for a stale version and `QdConfigValidationError(errors)` for late errors.

Validation, the same on every server:

| Type | Value | `min` / `max` | `pattern` | `options` |
|---|---|---|---|---|
| `string`, `secret` | string | length | the value | allowed values |
| `url` | absolute URL (`scheme://...`) | length | the value | |
| `number` | finite number | value | | |
| `boolean` | `true` / `false` | | | |
| `enum` | one of `options` | | | required |
| `string[]` | array of strings | item count | each item | each item |
| `duration` | `<integer><ms\|s\|m\|h\|d>` (`500ms`, `30s`, `15m`, `12h`, `7d`) | milliseconds | | |
| `json` | any JSON value | | | |

`required` refuses `''` and `[]`, and `null` when there is no default.

### Registering providers

```typescript
import { QdStoredConfigProvider, JsonFileConfigStore } from '@qodalis/server-node';

createQdServer({
    configure: (builder) => {
        builder.setConfigStore(new JsonFileConfigStore('./data/config.json'));
        builder.addConfigProvider(new QdStoredConfigProvider({
            id: 'billing',
            title: 'Billing',
            sections: [{
                id: 'invoices',
                title: 'Invoices',
                settings: [
                    { key: 'dueDays', type: 'number', default: 30, validation: { min: 1, max: 90 }, apply: (v) => (billing.dueDays = v as number) },
                    { key: 'apiKey', type: 'secret', apply: (v) => billing.setKey(v as string | null) },
                    { key: 'region', type: 'string', mutable: false, value: () => billing.region },
                ],
            }],
        }));
    },
});
```

`QdStoredConfigProvider` describes settings in code: the server attaches its store ([which one](#stores)) when the
provider is registered and calls `apply` with every stored value, then after each change (with the default after a
reset).
`provider.value(section, key)` reads a setting, secrets included, for the host's own code. Any object implementing
`IQdConfigProvider` (and `IQdConfigWriter`) works too. Modules bring providers in `configProviders`
(`builder.addModule`), plugin results in `configProviders` (`mountPlugin`). A provider registered under a built-in id
replaces the built-in one.

### Stores

| Store | Source | Where |
|---|---|---|
| `InMemoryConfigStore` (default) | `runtime` | memory: changes apply at once and are lost on restart |
| `JsonFileConfigStore(path)` | `file` | one JSON file, rewritten on every change (temp file + rename, mode 0600) |
| `JsonFileConfigStore(path, { section: 'qd' })` | `file` | a section of the app's own JSON settings file (like .NET's appsettings.json): `qd`, or nested as `app.qd` / `app:qd`. The file is re-read on every write and only the section replaced: the other keys, their order, the indentation and the file's mode stay |
| `QdDatabaseConfigStore({ connection })` (databases plugin) | `database` | table `QdConfig` (PostgreSQL, MySQL, SQL Server, SQLite), one row per section, changes in a transaction with the row locked; migration source `qd-config` |
| `QdRedisConfigStore({ url \| client })` ([config-redis plugin](plugins/config-redis/README.md)) | `database` | one Redis hash per section (`qd:config:<provider>:<section>`), writes checked against the version by a Lua script |

A store keeps only the values changed from their defaults, with a version per section, keyed by provider and
section: one store can serve several providers. **Each provider can have its own store.** The store a provider gets,
in this order:

1. the host's store for its id: `createQdServer({ config: { stores: { jobs: redisStore } } })` or
   `builder.setConfigStore(redisStore, 'jobs')`;
2. the provider's own: `new QdStoredConfigProvider({ ..., store })` (or `provider.setStore(store)` before it is
   registered), or `setConfigStore(store)` on the builder of the plugin that adds it: `QdJobsBuilder` (`jobs`),
   `QdUsersBuilder` (`users`), `QdPortalBuilder` (`portal`), `QdAdminBuilder` (`logs`);
   `createCustomConfigProvider({ store })`;
3. the default store: `createQdServer({ config: { store } })` or `builder.setConfigStore(store)`;
4. in memory.

```typescript
import { JsonFileConfigStore } from '@qodalis/server-node';
import { QdDatabaseConfigStore, postgresConnection } from '@qodalis/server-plugin-databases';
import { QdRedisConfigStore } from '@qodalis/server-plugin-config-redis';

const database = new QdDatabaseConfigStore({ connection: postgresConnection(pool) });
const server = createQdServer({
    config: {
        store: new JsonFileConfigStore('config/app.json', { section: 'qd' }),   // every other provider
        stores: {
            jobs: new QdRedisConfigStore({ url: process.env.REDIS_URL }),
            users: database,
            billing: database,                                                      // one store, two providers
        },
    },
});
await server.config.ready();
```

Set the default store before the server is created; a store for an id before that provider is registered (plugins
mounted later can still get one after the server is created). Stored values are applied while the server starts;
`await server.config.ready()` before listening: it waits for every store (its optional `ready`, e.g. a database
store's table) and every provider's values. Versions and conflicts are per store and section, as before. Implement
`IQdConfigStore` (`read(provider, section)`, `write(provider, section, changes, expectedVersion?)`, optional
`describe()` and `ready`) to keep them elsewhere. Secrets are stored as given: keep the file, table or keys readable by
the server only.

Every store says where it keeps the settings with `describe()`: `{ kind, title, detail, persistent }` (`kind`:
`memory`, `file`, `database`, `redis` or `custom`), shown as each stored provider's `store` and as `defaultStore` by
`GET /api/v1/qd/config`, on the Console's Config page and by `config list`. `detail` names the file (relative to
the working directory, or its name only outside it) and its section, the dialect, database name and table
(`PostgreSQL database qd, table QdConfig`), or the Redis host, port, database and key prefix, never credentials or
a connection string. A custom store without `describe()` is shown as
`{ "kind": "custom", "title": "Custom store", "detail": "<class name>" }`, persistent unless its `source` is `runtime`.

| Store | `describe()` | `config list` |
|---|---|---|
| `InMemoryConfigStore` | `{ "kind": "memory", "title": "In memory", "detail": "", "persistent": false }` | `In memory` |
| `JsonFileConfigStore` | `{ "kind": "file", "title": "JSON file", "detail": "qd-demo-config.json", "persistent": true }` | `JSON file (qd-demo-config.json)` |
| `JsonFileConfigStore` with `section` | `{ "kind": "file", "title": "JSON file", "detail": "config/app.json, section qd", "persistent": true }` | `JSON file (config/app.json, section qd)` |
| `QdDatabaseConfigStore` | `{ "kind": "database", "title": "Database", "detail": "PostgreSQL database qd, table QdConfig", "persistent": true }` | `Database (PostgreSQL database qd, table QdConfig)` |
| `QdRedisConfigStore` | `{ "kind": "redis", "title": "Redis", "detail": "cache:6379/0, prefix qd:config", "persistent": true }` | `Redis (cache:6379/0, prefix qd:config)` |

### Built-in providers

| Provider | Order | Sections and settings | Writable |
|---|---|---|---|
| `server` | 0 | `runtime`: platform, platformVersion, version, nodeEnv, pid, hostname, os, startedAt, uptime | no |
| `auth` (admin plugin) | 10 | `admin`: mode (`password`, `users`, `external`), username, defaultCredentials, jwtSecretConfigured, signInUrl | no |
| `host` | 20 | `options`: basePath, qdRoutes, enableShell, shellAuth, trustProxy, maxTableRows, protected; `environment`: the allowed environment variables, secrets masked | no |
| `cors` | 30 | `cors`: mode (read-only), allowedOrigins | allowedOrigins: CORS (in `origins` mode), WebSocket upgrades, the MCP endpoint and CSRF checks follow it at once |
| `mcp` | 40 | `mcp`: enabled, path (read-only), tools, exclude, instructions, readOnly | when MCP is on |
| `filesystem` | 50 | `filesystem`: storage, allowedPaths (read-only), maxUploadBytes | maxUploadBytes |
| `jobs` (jobs plugin) | 60 | `history`: maxAge, maxRunsPerJob, failedMaxAge, failedMaxRunsPerJob, pruneInterval (read-only) | the retention defaults (the next prune applies them) |
| `users` (users plugin) | 70 | `sessions`: sessionTimeout, maxSessionLifetime; `security`: maxLoginAttempts, lockout, minPasswordLength; `serverAccess`: serverAccessPermission (writable); `access`: protectServer, signIn, allowNonExpiringTokens, apiTokensWithExternalAuth, usersReadOnly, groupsReadOnly (read-only) | sessions, security and serverAccessPermission |
| `logs` (admin plugin) | 80 | `buffer`: capacity (100-100000), minLevel | yes |
| `custom` | 1000 | `custom`: free keys (the admin plugin's former `custom` section) | yes |

The `host` provider lists only an allowlist of environment variables: `QD_*`, `NODE_ENV`, `PORT`, `HOST`, `TZ` and
`LANG` (`DEFAULT_ENVIRONMENT_ALLOW`); PATH, session ids, socket paths and the rest stay out. Add names with
`createQdServer({ config: { environment: { allow: ['APP_*', 'REGION'] } } })`, or replace the list with `include`
(`include: ['*']` shows every variable; `exclude`, default `npm_*`, applies after it). A variable that is shown is a
secret (value never returned, `isSet` only) when its name contains SECRET, PASS (PASSWORD, PASSWD, PASSPHRASE), PWD_,
TOKEN, KEY, SESSION, CREDENTIAL, AUTH, PRIVATE, CONN (CONNECTION, CONNSTR), DSN, COOKIE, SALT, SIGNATURE or CERT, in any
case, when it matches a `secrets` pattern (`secrets: ['MY_*']`), or when its value is a URL with credentials
(`scheme://user:password@host`).
The filesystem roots stay read-only on purpose: widening what the server may read is a deployment decision.

Each provider says where its settings come from (`storage`: `{ kind, description, sources }`; a provider sets it with
its optional `storage` property):

| `kind` | Providers | Meaning |
|---|---|---|
| `store` | `cors`, `mcp`, `filesystem`, `jobs`, `users`, `portal`, `logs`, `custom` (every `QdStoredConfigProvider`) | changes are saved to its config store (the provider's `store`) |
| `runtime` | `server` | read from the running server process |
| `options` | `host` (sources `Server options`, `Environment variables`), `auth` | the options the server or plugin was created with |
| `environment`, `configuration` | (the .NET server's `host` lists its IConfiguration sources) | environment variables; the host's configuration |
| `custom` | a provider without `storage` | `Saved by the provider` (a writer) or `Read by the provider` |

### API

Served by the admin plugin (`/api/v1/qd/config`, behind the Console's sign-in; on a protected server the route
also needs `config:read` for GET and `config:write` for PATCH). It replaces the former `GET/PUT /api/v1/qd/config`.

| Method | Path | Answer |
|---|---|---|
| GET | `/api/v1/qd/config` | `{ "defaultStore": {...}, "providers": [provider, ...] }`: the store providers use unless they have their own, and the providers the caller may see, by `order` then id, each stored one with its `store` |
| GET | `/api/v1/qd/config/{provider}` | one provider (with its `store`) |
| PATCH | `/api/v1/qd/config/{provider}/{section}` | body `{ "changes": { "key": value }, "version": "3" }` (`version` optional) |

```json
{
  "defaultStore": { "kind": "file", "title": "JSON file", "detail": "config/app.json, section qd", "persistent": true },
  "providers": [
    {
      "id": "cors",
      "title": "CORS",
      "description": "Origins allowed to call the server from a browser and to open its WebSockets",
      "order": 30,
      "writable": true,
      "storage": { "kind": "store", "description": "Changes are saved to its config store", "sources": [] },
      "store": { "kind": "database", "title": "Database", "detail": "PostgreSQL database qd, table QdConfig", "persistent": true },
      "sections": [
        {
          "id": "cors",
          "title": "CORS",
          "description": "",
          "mutable": true,
          "version": "2",
          "allowCustomKeys": false,
          "entries": [
            {
              "key": "allowedOrigins", "label": "Allowed origins", "description": "Exact origins ...",
              "type": "string[]", "value": ["https://app.example"], "default": [], "source": "database",
              "mutable": true, "requiresRestart": false, "sensitive": false, "editor": "origins"
            },
            {
              "key": "apiKey", "label": "apiKey", "description": "", "type": "secret", "value": null, "default": null,
              "source": "runtime", "mutable": true, "requiresRestart": false, "sensitive": true, "isSet": true
            }
          ]
        }
      ]
    }
  ]
}
```

Every entry has all of `key`, `label`, `description`, `type`, `value`, `default`, `source`, `mutable`,
`requiresRestart` and `sensitive`; `validation` and `editor` when set; `isSet` for sensitive entries, whose `value`
and `default` are always `null`. A section's `version` is `null` when it is read-only. A provider's `writable` is
true when it implements the writer and the caller holds `config:write`; its `storage` says where its settings come
from (`sources` always present, `[]` when none). A provider that saves to a store (`storage.kind` `store`) has its
`store` (`{ kind, title, detail, persistent }`), in the list and in `GET /config/{provider}`; other providers have
none. `defaultStore` is in the list only.

| PATCH answer | Body |
|---|---|
| 200 | `{ "provider": "cors", "section": { ...as above }, "applied": ["allowedOrigins"], "requiresRestart": false, "version": "3" }` |
| 400 | `{ "error": "validation failed", "errors": { "allowedOrigins": "'x' is not an origin (...)" } }`; also `changes must be a non-empty object`, `version must be a string`, `config provider server is read-only`, `config section users.access is read-only` |
| 403 | `{ "error": "forbidden: missing permission config:write" }` (or the provider's `requiredPermission`) |
| 404 | `{ "error": "unknown config provider: x" }`, `{ "error": "unknown config section: cors.x" }` |
| 409 | `{ "error": "version conflict", "version": "4" }` |

Per-key messages: `unknown setting`, `read-only`, `invalid key: use letters, digits, _, - and .`, and the
validation messages (`must be a number`, `must be at least 1`, `must be one of: a, b`, `is required`, ...).

### Permissions, audit, events, MCP

- **Permissions** (core's catalog, group `Config`): `config:read` to see the providers (secrets stay hidden),
  `config:write` to change them, plus a provider's own `requiredPermission` for both. On a server without
  authentication everything is allowed (the API still needs the Console's sign-in).
- **Audit**: every change writes `config.update` to the auth provider's audit log (the users plugin's), or to
  `builder.setConfigAuditStore(store)`: `username`/`actor` the caller (`anonymous` without one), `target`
  `config:<provider>.<section>`, `details` `<provider>.<section>: key1, key2`, `properties`
  `{ provider, section, version, store, via, changes: [{ key, old, new }] }` with secrets as `***` (`null` when unset);
  `store` is the kind of store written (`file`, `database`, `redis`, ...), never its detail.
- **Event**: `config:changed` `{ provider, section, keys, version, requiresRestart, store, user }` (`store`: the
  kind written, plus `origin`, the id of the copy that saved), audience `config:read`, never values: open Consoles reload the provider.
  **Settings reach every copy**: on a `config:changed` from another copy, the core's stored providers and the Console plugins' settings (admin plugin) read the
  named section again from the store and run its `apply` as a local save does; a copy ignores its own event. A section that cannot be read or applied keeps its
  old value, logs a warning and fails the health entry `config:reload` until a later reload of it works. The subscription is a system one titled "Reloads
  changed settings" (source `core`, and the admin plugin's for `console-plugins`) in `GET /events/subscribers`. **A reload never puts an older value over a newer
  one**: reloads and saves of one section run one at a time, and a snapshot is applied when its version differs from the one the copy holds (a store that lost a section counts again from 1, so a newer-only rule would leave the copy on the old value for ever). **Settings
  catch up**: a failed reload is tried again after 5 s, 10 s, 20 s ... at most 5 minutes, until it works, and every 5 minutes each copy compares the versions of its
  sections with the store (one query for all sections when the store has `versions(sections)`: the database and Redis stores and the memory and JSON file ones do;
  a store without it makes the copy read every section) and reloads the ones whose version differs, so a lost `config:changed` is repaired; `config:reload` fails while a
  section is behind. Option `config: { catchUp: { retryBaseMs, retryMaxMs, checkIntervalMs } }` is for tests.
- **MCP** (when `mcp` is on): `config_list` (the default store, providers with their `storage` and `store`, and section summaries) and `config_get` (`provider`,
  `section?`, `key?`), read-only, need `config:read`; `config_set` (`provider`, `section`, `changes`, `version?`)
  needs `config:write` and is not read-only, so the MCP client's `QD_READ_ONLY` and the endpoint's own
  `mcp: { readOnly: true }` hide and refuse it. Errors come back as `isError` with `{ error, errors?, version? }`.

## Restart

Some changes take effect only after a restart: a setting with `requiresRestart`, a plugin installed later. The server
keeps the list of them and can restart itself, from the Console, `admin restart --yes` (admin plugin) or the API.

```ts
const server = createQdServer({
    // 'auto' (default): 'exit' under a detected supervisor, else not supported
    // 'exit': exit with exitCode (default 75) for Docker (restart policy), systemd (Restart=always), PM2 or Kubernetes
    // 'self': start the same command again (same arguments, environment, working directory, stdout/stderr), then exit
    // 'handler': your function, after the graceful shutdown
    restart: { mode: 'self' },
});
server.restart.markRequired({ id: 'plugin:tickets', source: 'tickets', description: 'Tickets plugin installed' });
server.restart.clearRequired('plugin:tickets');
server.restart.onShutdown('pool', () => pool.end()); // your own clean-up, in registration order
```

- **Pending list**: `markRequired({ id, source, description })` (once per id), `clearRequired(id)`; empty after every
  start. The config service marks a changed entry with `requiresRestart` as `config:<provider>.<section>.<key>`
  (source `config`, `CORS: Mode changed`) and clears it when the value is set back to what it was at start.
- **Supervisor detection** (`auto`): PM2 (`pm_id`), systemd (`INVOCATION_ID`), Kubernetes (`KUBERNETES_SERVICE_HOST`,
  `kubepods` in `/proc/1/cgroup`), Docker (`/.dockerenv`, `docker` in `/proc/1/cgroup`). Without one, restarting is not
  supported until `restart.mode` is set.
- **Graceful shutdown**: stop accepting connections, wait for in-flight requests (up to `drainTimeoutMs`, 10 s),
  close every WebSocket (events, logs, shell) with **1012** (service restart), then the hooks: mounted job schedulers
  stop, mounted plugins' `dispose()`, `onShutdown` functions. The HTTP server is the one `eventSocketManager.attach(server)`
  got (or the one serving the requests).
- **`self`** re-runs `process.execPath` with `process.execArgv` and `process.argv` (so `tsx`, `node --import ...`
  keep working), detached, stdin ignored, stdout and stderr inherited: under `nohup ... >> server.log` the new process
  appends to the same file. This process then exits 0.
- **Sign-in**: on a server without an auth provider protecting it, restarting is refused (403) unless
  `restart.allowAnonymous` or `allowAnonymousAdmin` is set.

| Route | Permission | Does |
|---|---|---|
| `GET /api/v1/qd/server/restart` | `admin:access` | The status below |
| `POST /api/v1/qd/server/restart` `{ reason? }` | `server:restart` | 202 `{ restarting: true, pending: [ids] }`, then the restart; 409 `{ error: 'restart not supported: no supervisor detected; set restart.mode' }` or `restart already in progress`; 403 without sign-in |

```json
{
  "supported": true,
  "mode": "self",
  "supervisor": null,
  "startedAt": "2026-11-25T10:00:00.000Z",
  "pending": [
    { "id": "config:cors.cors.mode", "source": "config", "description": "CORS: Mode changed", "since": "2026-11-25T10:04:05.000Z" }
  ]
}
```

`mode` is the mode in effect (`auto` shows `exit`), null when not supported, with `reason`
(`no supervisor detected; set restart.mode`). `startedAt` changes once the server is back: poll it (or
`GET /api/qd/versions`) to know when.

- **Permission** `server:restart` (core catalog, group `Server`).
- **Audit** `server.restart`: `target` `server`, `details` the reason, `properties` `{ reason, by, pending, mode, supervisor, via }`.
- **Events** (audience `admin:access`): `server:restart-required` `{ pending }` whenever the list changes,
  `server:restarting` `{ reason, by, pending, mode }` before the shutdown.

## Terminal commands

The server registers `config` (leave it out with `createQdServer({ config: { command: false } })`); plugins add
theirs (`databases`, ...). Paths are `<provider>.<section>.<key>`: the provider id has no dots, the section is the
longest section id that matches, the rest is the key.

| Command | Permission | Does |
|---|---|---|
| `config`, `config list` | `config:read` | The default store, then a table of the providers' sections (setting count, version, writable, the provider's store); each row opens `config get` |
| `config get <provider>[.<section>[.<key>]]` | `config:read` | A provider, a section, or one setting with its default, source, rules and version |
| `config set <provider>.<section>.<key> <value> [--expected-version v]` | `config:write` | Changes a setting; a stale `--expected-version` is refused (not `--version`: the web CLI answers that flag itself) |
| `config reset <provider>.<section>.<key> [--expected-version v]` | `config:write` | Back to the default (clears a secret, removes a free key) |

Values are read as the setting's type: numbers, `true`/`false`/`yes`/`no`/`on`/`off`, lists as `a,b,c` or a JSON
array, `json` as JSON; a new key of the custom section as JSON when it parses, else as text. Validation errors are
printed per key; secrets are accepted and never printed (`(set)` / `(not set)`).

```text
$ config list
Default store: JSON file (config/app.json, section qd), kept across restarts
Provider  Title   Section  Settings  Version  Writable  Store
server    Server  runtime         9           ✗
cors      CORS    cors            2  0        ✓         JSON file (config/app.json, section qd)
jobs      Jobs    history         5  3        ✓         Redis (cache:6379/0, prefix qd:config)
custom    Custom  custom          0  0        ✓         Database (PostgreSQL database qd, table QdConfig)

$ config get cors.cors
╭ cors.cors  CORS  (version 0)
│ Key             Value    Type      Source   Mutable  Restart
│ mode            origins  enum      default  ✗        ✗
│ allowedOrigins  []       string[]  default  ✓        ✗

$ config set cors.cors.allowedOrigins https://app.example,http://localhost:*
Updated cors.cors.allowedOrigins = ["https://app.example","http://localhost:*"] (version 1)

$ config set users.sessions.sessionTimeout 10s
Error: validation failed
  sessionTimeout: must be at least 1m

$ config set cors.cors.allowedOrigins https://other.example --expected-version 0
Error: version conflict (current version 1)

$ config set custom.custom.stripeKey sk_live_123
Updated custom.custom.stripeKey = sk_live_123 (version 1)

$ config reset cors.cors.allowedOrigins
Reset cors.cors.allowedOrigins = [] (version 2)
```

(A free key of the `custom` section is not a secret: keep secrets in a provider that declares them `secret`.)

### Plugin commands

Every plugin README has a `Terminal commands` section. Commands served by this server (registered by `mountPlugin`
or `addModule`; permissions enforced on a protected server, along the command chain):

| Plugin | Commands | Permission |
|---|---|---|
| [admin](plugins/admin/README.md#terminal-commands) | `admin status [--history]`, `admin plugins [list\|show\|enable\|disable <id>\|deps\|search\|info\|installed\|install\|update\|remove]` (plan with `--dry-run`; disable and remove ask first), `admin updates [check]`, `admin console [list\|search\|info\|config\|install\|update\|remove]` (remove asks first), `admin clients`, `admin logs [--level] [--search] [--service] [--since] [-n]`, `admin restart [--yes]` (asks first) | `admin:access`; `logs` also `logs:read`; `restart` also `server:restart`; plugin changes `plugins:install`, Console plugin changes `console:install`; `updates` `updates:read` or `plugins:install` |
| [databases](plugins/databases/README.md#terminal-commands) | `databases list\|stats\|migrations\|runs\|up\|down` (`down` asks first; `--yes`) | `databases:read`; `up`/`down` `databases:migrate` |
| [flows](plugins/flows/README.md#terminal) | `flows list\|show [--yaml]\|validate\|check\|import\|export\|publish\|enable\|disable\|duplicate\|delete\|run\|steps\|sources [reload <id>]`, `flows run show\|trace\|debug <id>` and `run --debug`, `flows runs [list\|show\|cancel\|retry\|prune]` (`delete` and `prune` need `--yes`; `run --wait` exits 1 unless the run completed); MCP tools `flows_list`, `flows_get`, `flows_steps`, `flows_schema`, `flows_check_yaml`, `flows_import`, `flows_export`, `flows_validate`, `flows_save_draft`, `flows_publish`, `flows_set_enabled`, `flows_run`, `flows_runs`, `flows_stats`, `flows_run_get`, `flows_run_explain`, `flows_run_retry`, `flows_run_cancel`, `flows_sources` | `flows:read`; edit commands `flows:edit`; publish, enable, disable `flows:publish`; run, cancel, retry `flows:run`; prune and sources `flows:admin` |
| [messaging](plugins/messaging/README.md#terminal-commands-and-mcp) | `messaging send`, `log`, `show <id>`, `retry <id>`, `providers list\|test`, `templates list\|preview`, `suppress list\|add\|rm` | `send` `messaging:send`; `log`, `show` `messaging:read`; `retry`, `templates` `messaging:manage`; `providers`, `suppress` `messaging:admin` |
| [content](plugins/content/README.md#terminal-commands) | `content [stats]`, `content articles list\|show\|publish\|hide\|rm`, `content sources list\|fetch`, `content comments queue\|approve\|spam\|rm` | `content:read`; `publish` `content:publish`, `hide` `content:write`, `rm` `content:admin`; sources `content:sources`; comments `comments:moderate` |
| [docker](plugins/docker/README.md#terminal-commands) | `docker [hosts\|ps\|inspect\|logs\|stats\|start\|stop\|restart\|kill\|pause\|unpause\|rm\|exec\|images\|pull\|rmi\|stacks (compose) [up\|down\|rm]\|volumes\|networks\|system ...]` (removals and prunes ask first; `--yes`; `--host`, `--json`) | `docker:read`; actions `docker:manage`; `exec` `docker:exec`; removals, prunes, create, `stacks up\|down\|rm` `docker:admin` |
| [docs](plugins/docs/README.md#terminal-commands) | `docs list [--group]`, `docs read <slug>` | none |
| [public-api](plugins/public-api/README.md#terminal-commands) | `api usage [--user <name\|id>] [--days N]` | none for your own; `tokens:read` for another account |
| [aws](plugins/aws/README.md#terminal-commands) | `aws configure\|status\|s3\|ec2\|lambda\|cloudwatch\|sns\|sqs\|iam\|ecs\|dynamodb ...` | `aws:read`; changes also `aws:write` |
| [weather](plugins/weather/README.md#terminal-commands) | `weather [current\|forecast] [location]` | none |

Lists take `--json`. Plugins driven by web CLI plugins: jobs (`server jobs ...`, `@qodalis/cli-server-jobs`), users
and audit (`adduser`, `token`, `link approve`, `audit`, ..., `@qodalis/cli-users`), data explorer (`data-explorer`,
`@qodalis/cli-data-explorer`), filesystem (`scp`, `@qodalis/cli-scp`), live logs (`server logs`,
`@qodalis/cli-server-logs`). Commands a module declares can bring their permissions to the catalog:
`ICliModule.permissions` (`{ name, description, group }`, added by `addModule` with surface `cli`).

## Built-in processors

| Command | Description | Permission |
|---|---|---|
| `http` | HTTP `get` / `post` requests sent from the server (module `core`) | `http:request` |

Hosts opt in: `builder.addProcessor(new CliHttpCommandProcessor())` (the standalone server adds it). `http:request` is in
core's permission catalog (group Commands); on a protected server the command and its sub-commands are refused without it.

The example commands `echo`, `status`, `time`, `hello`, `math`, `system`, `hash` and `base64` live in the demo app
([demo/src/demo-module.ts](demo/src/demo-module.ts)), registered as the `demo` module.

A command added with `addModule` is listed by `GET /api/v1/qd/commands` under the module's name (`module`) unless it
names a module itself, so the Console's Plugins page groups it with its module.

Each command, and each sub-command in `processors`, lists the permissions it declares itself as `requiredPermissions`;
the field is left out when it declares none. Running a command also needs the permissions of the commands above it and,
on a protected server, `commands:execute`; neither is repeated:

```json
{
  "command": "aws",
  "module": "aws",
  "requiredPermissions": ["aws:read"],
  "processors": [
    {
      "command": "s3",
      "processors": [
        { "command": "ls" },
        { "command": "rm", "requiredPermissions": ["aws:write"] }
      ]
    }
  ]
}
```

## Docker

```bash
docker run -p 8047:8047 ghcr.io/qodalis-solutions/server-node
```

The image runs the standalone server and accepts the same environment variables. `docker-compose.yml` builds and runs the demo server (`demo/Dockerfile`) on port 8047.

## Versioning

Every package in this repository (`@qodalis/server-node`, `@qodalis/server-abstractions` and every `@qodalis/server-plugin-*`) has the same version, and so do the .NET and Python servers' packages: `3.8.0` today. The version line follows Qodalis CLI 3 and the Qodalis Console (one major version for the servers, the Console and the CLI). A release bumps all of them together, even packages that did not change, so one version number describes a whole server release. Install the same version of every `@qodalis/server-*` package you use.

## Development

```bash
npm install
npm run build        # tsc -> dist/
npm test             # vitest run (data explorer wall-clock tests are skipped when CI is set, DX_TIMING=1 runs them; "(completes)" variants run instead)
npm run test:heavy   # the heavy tests only (QD_TEST_HEAVY=1 vitest run), see below
npm run test:watch   # vitest in watch mode
npm run dev          # standalone server with watch (tsx)

cd demo && npm install && npm start   # full demo: all plugins, users (root / root), MCP, shell
```

**Heavy tests.** A test whose purpose is scale or timing (hostile inputs of 100,000+ characters, 10,000 requests) lives in a file named `*.heavy.test.ts`.
`npm test` and the pull-request checks leave these files out; each keeps a small version of the same cases in the normal run, so the code stays covered.
`npm run test:heavy` (`QD_TEST_HEAVY=1`) runs only the heavy files; run it before a release (locally, or the manual workflow *Heavy tests* on GitHub, which also runs the wall-clock cases of CI with `DX_TIMING=1`).
Pull requests run the tests in four parallel shards (`vitest run --shard=i/4`); to run one locally: `npx vitest run --shard=1/4`.

### Try the services with the demo

`docker compose -f docker-compose.services.yml up -d` starts PostgreSQL (`postgres/postgres`, database `qd`), RabbitMQ (management on http://localhost:15672, `guest/guest`) and Redis. Start the demo (`cd demo && npm start`) with the variables of what you want to see; each needs the packages built (`npm run build` at the root):

| To try | Start the demo with | What to look at |
|---|---|---|
| The events over a database (SQLite file) | `QD_DEMO_EVENTS=database` | `events transport`; `demo fail-event` fills the dead letter group `demo.always-fails`, then `events dead-letters --group demo.always-fails`, `events replay`. A second copy: same `QD_DEMO_DB`, another `PORT` and `QD_INSTANCE_ID` |
| The events over PostgreSQL | `QD_DEMO_EVENTS=database QD_DEMO_POSTGRES=postgres://postgres:postgres@localhost:5432/qd QD_DEMO_EVENTS_DB=postgres` | the same commands; the tables `QdEvents`, `QdEventGroups`, `QdEventDeliveries` in the database `postgres` of the Console's Databases page |
| The events over RabbitMQ | `QD_DEMO_EVENTS=rabbitmq QD_RABBITMQ_URL=amqp://guest:guest@localhost:5672 QD_EVENTS_SECRET=<32 or more characters>` | the queues of each group in the management page; `events transport` |
| The cache in Redis (two levels) | `QD_CACHE_REDIS_URL=redis://localhost:6379` (add `QD_CACHE_BACKEND=redis` for Redis alone) | `cache stats`, `cache keys`; two copies share the entries, and a change on one drops the other's memory copy. Give every deployment that shares a Redis its own `QD_DEPLOYMENT_ID` |
| Two copies | the same variables, another `PORT` and `QD_INSTANCE_ID` for the second | `events connections`, a flow run on one copy that waits for an event published on the other |

A demo that is not started with a variable behaves as before (events and cache in memory).

### Site flows in the demo

The demo site Harbor (`/site`) has four pages in its main menu whose forms start flows, and three flows that need no visitor. All are made once, as ordinary flows (editable; the site's Flows tab lists them; a record that exists is left alone). The code is `demo/src/demo-site-interactions.ts`; `src/__tests__/site-demo-interactions.test.ts` runs every row below.

| Page | Do | Expected | Where to look |
|---|---|---|---|
| `/site/contact` | topic *sales* | a captured email and a task in DEMO | Messaging, Captured; Tasks, DEMO |
| | topic *support* | an urgent-priority task | Tasks, DEMO |
| | topic *other* | a notification (people with `admin:access`) | the Console bell |
| | topic *break* | the run fails on purpose | Flows, Runs (red run, step `boom`) |
| `/site/newsletter` | subscribe | the run waits one minute, then a welcome email | Flows, Runs (waiting); Messaging, Captured |
| `/site/guestbook` | sign it | an approval task in DEMO; move it to *Done* and the entry is approved and shows on the page, to *Cancelled* and it is rejected and never shows (the form has moderation on) | Tasks, DEMO; the page; the submission status |
| `/site/quote` | ask for a quote | the estimate (9, 29 or 79 EUR per seat by plan, times the seats) in a captured email and written into the request (a field only a flow sets); the request, with its estimate, appears in the list on the page | Messaging, Captured; the page |
| Console | publish a page | a notification, and the announcement bar of the home page (the site text `announcement`, bound to the banner) names the page | the Console bell; `/site` |
| Console | publish the site | an HTTP call to Open-Meteo (allowed host) | Flows, Runs, step `call` |
| (Monday 03:00) | run `site-demo-rebuild` now | the site is published again | Flows, Runs |

### Flows and runtime jobs in the demo

The demo loads read-only example files that follow their files (edit one and it reloads): `demo/flows/*.flow.yaml` (source `demo-flows`) and `demo/jobs/*.job.yaml` (source `demo-jobs`). They are byte-equal copies of the canonical examples in the web-cli spec; a test keeps the copies in step. Flows and runtime jobs are kept in the demo SQLite database, so runs and jobs created in the Console survive a restart. The HTTP step and HTTP jobs may call `api.open-meteo.com` and `cli.qodalis.com` only.

| Example | Shows | Try it |
|---|---|---|
| `hello` | manual trigger with an input schema, a template, `notify`, an output | `flows run hello --input '{"name":"Ana"}' --wait` |
| `roll-dice` | the host's own step `demo.roll_dice` (`demo/src/demo-flows.ts`, added with `addStep`) and a branch on it | `flows run roll-dice --wait` |
| `weather-check` | a schedule trigger, `http` with retries and an error branch, `switch` (needs the network) | `flows run weather-check --wait` |
| `welcome-user` | the event `user:created`, `wait`, `command`, `publish_event` | create a user in the Console |
| `failed-job-alert` | the event `job:failed` with a filter and a notification with a link | make a job fail |
| `refund-approval` | manual `params`, a task for the group `admin` with a form, a 2-day due time and a branch per outcome and for the timeout | `flows run refund-approval --input '{"amount":120,"order":"A-17"}'`, then `flows tasks` |
| `nightly-report` | a schedule trigger, `loop` over a list, `log`, `run_flow` (starts `hello` for each name), a final `check` | `flows run nightly-report --wait` |
| `order-fulfilment` | a webhook, `check`, `loop`, `switch`, tasks with an escalation, `jobs.trigger` (job `pack-order`), `messaging.send`, one alert step for every failure; lanes System, Finance, Warehouse | `GET /api/v1/qd/flows/order-fulfilment/webhook` for the URL, then `curl -X POST` an order |
| `incident-response` | the event `job:failed`, `wait_for_event` with a timeout branch, a task with three outcomes, `jobs.trigger` with retries and an error branch, `run_flow` (`notify-on-call`), `publish_event` | make a job fail |
| `notify-on-call` | the subflow `incident-response` calls: manual `params`, `notify` | `flows run notify-on-call --input '{"message":"test"}' --wait` |
| `employee-onboarding` | `params`, a task for a user taken from the input, the custom action `create_account` (`addAction`, `demo/src/demo-flows.ts`), a `loop` that creates one task per checklist item for the group `it`, a `wait` until a date, lanes HR, Manager, IT | `flows run employee-onboarding --input '{"name":"Dana","email":"dana@example.com","startDate":"2020-01-01T09:00:00Z","manager":"root"}'` |
| `hello-from-code` | a flow added in code (`addFlow`), origin `code` | `flows run hello-from-code --wait` |
| `prune-flow-runs`, `ping-site`, `daily-hello`, `greet`, `pack-order` (jobs) | a command job, an HTTP job, a job that starts the `hello` flow, jobs with a parameter (`greet`, `pack-order`) | `jobs definitions test ping-site` |

The tasks of these flows are for the groups `admin`, `finance` and `it`, and for the user named in the input. The demo seeds the groups `finance` and `it` and two users on every start (the users plugin keeps its data in memory, so nothing survives a restart): `ann` (finance) and `bob` (it), both with the demo password `demo`; `root` (password `root`) is in `admin`, `finance` and `it`. Sign in, then use Tasks (or `flows tasks`).

In the Console open Flows (the list shows each flow's origin, Run starts it) and Jobs (the five example jobs are listed with origin `file`; New creates a job of your own). In the terminal: `flows list`, `flows sources`, `flows runs list`, `jobs definitions list`.

| Path | Contents |
|---|---|
| `src/` | Server factory, controllers, services, MCP, the built-in `http` command, standalone entry (`server.ts`) |
| `packages/abstractions/` | `@qodalis/server-abstractions` |
| `plugins/` | Plugin packages (users, admin, jobs, filesystem, data explorer, aws, weather) |
| `demo/` | Demo server with custom processors and every plugin |

## License

[MIT](LICENSE)
