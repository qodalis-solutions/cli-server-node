# @qodalis/cli-server-abstractions

Shared interfaces and base classes for building [Qodalis CLI](https://qodalis.com/) command processors. **Zero framework dependencies** — install this package when writing plugins, without pulling in Express, cors, or ws.

## Install

```bash
npm install @qodalis/cli-server-abstractions
```

## Quick Start

Create a custom command processor by extending `CliCommandProcessor`:

```typescript
import {
    CliCommandProcessor,
    CliProcessCommand,
    CliCommandParameterDescriptor,
} from '@qodalis/cli-server-abstractions';

export class GreetCommandProcessor extends CliCommandProcessor {
    command = 'greet';
    description = 'Greets a user by name';
    parameters = [
        new CliCommandParameterDescriptor('--name', 'Name to greet', true),
    ];

    async handleAsync(command: CliProcessCommand): Promise<string> {
        const name = command.args['name'] || 'World';
        return `Hello, ${name}!`;
    }
}
```

Then register the processor with the server package. See [`@qodalis/cli-server-node`](https://www.npmjs.com/package/@qodalis/cli-server-node) for server setup.

## API Reference

### Interfaces

| Interface | Description |
|-----------|-------------|
| `ICliCommandProcessor` | Contract for command processors: command name, description, author, parameters, sub-processors, `handleAsync()`, and the optional `handleOutputAsync(command, out, signal)` (output v2, first on every path) |
| `ICliOutput` | Where `handleOutputAsync` writes: `text`/`rich`/`heading`/`table`/`keyValue`/`panel`/`badges`/`tree`/`code`/`diff`/`sparkline`/`bar`/`callout`/`link`/`actions`, `progress`/`update`/`emit`, prompts `confirm`/`select`/`multiSelect`/`input`/`password`; `version`, `interactive` |
| `CliOutputBlock`, `CliOutputSpan`, `CliOutputColumn`, `CliOutputTone`, `CliOutputIconName` | The output v2 wire types (blocks, rich text spans, typed columns) |
| `CliPromptRequest`, `CliPromptAnswer`, `CliPromptAsker` | A prompt as sent (`event: prompt`), its answer, and the function a route gives the output to ask |
| `ICliCommandAuthor` | Author metadata: `name` and `email` |
| `ICliCommandParameterDescriptor` | Parameter declaration: name, type, required flag, aliases, default value |
| `CliProcessCommand` | Parsed command input: command name, value, args, chain commands, raw input, data payload |
| `CliPageRequest` | The rows a list command was asked for: `skip`, `take` |
| `CliTablePage` | The `page` of a table output: `skip`, `take`, `total?`, `hasMore`, `truncated?` |
| `ICliAuditStore` | Where the audit log is kept (`log`, `getEntries`, `clear`, optional `prune`); the audit plugin keeps it in memory by default |
| `AuditEntry`, `AuditMetadata`, `AuditQueryOptions` | An audit log entry, its request details, and the filters/paging of a query |
| `ICliEventBus` | The server's event bus: `publish(type, data?, audience?)` (never rejects) and `subscribe(pattern, handler)` → unsubscribe |
| `CliEvent`, `CliEventAudience` | An event (`type`, `timestamp`, `data`, `audience`) and who receives it over the events WebSocket (`permission`, `userId`) |
| `ICliConfigProvider` | A config provider: `id`, `title`, `description?`, `order?` (default 100), `requiredPermission?`, `getSections(context)` |
| `ICliConfigWriter` | The optional write side of a provider: `validate(sectionId, changes, context)` → per-key errors, `update(sectionId, changes, expectedVersion, context)` → `{ applied, requiresRestart, version }` |
| `CliConfigSection`, `CliConfigEntry`, `CliConfigValidation` | A section (`id`, `title?`, `entries`, `version?`, `allowCustomKeys?`) and a setting (`key`, `type`, `value`, `default`, `source`, `mutable`, `requiresRestart`, `sensitive`, `isSet`, `validation`, `editor`) |
| `CliConfigEntryType`, `CliConfigSource`, `CliConfigValue` | `string`, `number`, `boolean`, `string[]`, `enum`, `secret`, `json`, `duration`, `url`; `default`, `file`, `environment`, `database`, `runtime`; a JSON value |
| `CliConfigContext` | Who reads or changes: `caller?`, `hasPermission(permission)`, `via?` (`api`, `terminal`, `mcp`) |
| `ICliConfigStore`, `CliConfigStoredSection` | Where writable settings are kept: `source`, `read(provider, section)`, `write(provider, section, changes, expectedVersion?)`, optional `describe()` and `ready` (a promise or a function the server's `config.ready()` waits for); `{ values, version }`. Each provider may have its own; one store may serve several providers (keyed by provider and section) |
| `CliConfigStoreDescription`, `CliConfigStoreKind` | What a store says about itself: `{ kind, title, detail, persistent }`, `kind` `memory`, `file`, `database`, `redis` or `custom`; never credentials |
| `ICliConfigService` | The server's config service (`list`, `get`, `update`, `describeDefaultStore()`), served by the admin plugin |
| `CliConfigProviderView`, `CliConfigSectionView`, `CliConfigEntryView`, `CliConfigListView`, `CliConfigUpdateRequest`, `CliConfigUpdateResponse` | The JSON of `GET /api/v1/qcli/config` (`{ defaultStore, providers }`, each stored provider with its `store`) and `PATCH /api/v1/qcli/config/{provider}/{section}` |
| `ICliModule.configProviders` | Config providers a module brings, registered with it |
| `CliPluginDependencyDeclaration`, `CliPluginDependencies` | A server plugin's dependencies on other plugins (`requires`, `optional`, `requiresCapability`, `provides`; on `CliServerPluginManifest` and `CliPluginEntryInfo`), as declared and normalized |
| `CliPluginDependencyState` | One dependency and how it is doing: `{ kind, id, range?, order?, status, version?, providedBy?, message? }` (`status`: `ok`, `missing`, `incompatible`, `not-loaded`, `cycle`, `invalid`) |
| `CliPluginGraphNode`, `CliPluginGraphHost`, `CliPluginResolution` | The input and output of `resolvePluginDependencies` |
| `CliConsoleExtension` | A page a plugin adds to the Qodalis Console (`id`, `title`, `entry`, `group`, `permission`, `widgets`, ...) |
| `CliConsoleModulePage`, `CliConsoleModuleInfo` | A Console module a plugin serves (files at `prefix`, its extension) and the fields the plugin gives |

### Classes

| Class | Description |
|-------|-------------|
| `CliCommandProcessor` | Abstract base class implementing `ICliCommandProcessor` with sensible defaults |
| `CliCommandAuthor` | Simple implementation of `ICliCommandAuthor` |
| `CliCommandParameterDescriptor` | Simple implementation of `ICliCommandParameterDescriptor` |
| `CliPaging` | `--skip` / `--take` convention: `CliPaging.parameters()` and `CliPaging.from(command)` |
| `CliCollectingOutput`, `CliStreamingOutput` | The two `ICliOutput` implementations: collects (`/execute`, MCP: `blocks`, the last version of each id) or sends each block (`/execute/stream`); both downgrade for a v1 client |
| `CliPromptUnavailableError` | Thrown by a prompt that cannot be asked (not interactive, no default): exit code 1 and `This command needs an answer (<message>). Run it in an interactive terminal[, or pass --<flag>]` |
| `CliOutputV1Filter` | What a v1 client receives for v2 blocks in order (the first version of an id; a progress once done) |
| `CliStoredConfigProvider` | A provider of settings described in code (`sections[].settings[]` with `default`, `validation`, `validate`, `apply`, `value`); `value(section, key)` for the host's code. Changes are kept in its store: the host's store for its id, else its own (option `store`, `setStore(store)`; `ownStore`), else the server's default store, else memory; `store` is the one in use |
| `InMemoryConfigStore`, `JsonFileConfigStore`, `JsonFileConfigStoreOptions` | Config stores in memory (source `runtime`) and in a JSON file (source `file`, mode 0600), or with `{ section: 'qcli' }` in a section of the app's own JSON settings file (nested `app.qcli` or `app:qcli`; the rest of the file kept as it is); `describe()` says where they keep the settings (`config/app.json, section qcli`) |
| `describeCliConfigStore`, `describeCliConfigStoreLine`, `describeCliConfigStoreName` | A store's description (`custom` for a store without `describe()`), its `Default store:` line and its name in `config list` (`Redis (cache:6379/0, prefix qcli:config)`) |
| `CliConfigError` | A refused read or change: `status` (400, 403, 404, 409), `toJSON()` → `{ error, errors?, version? }` |
| `CliConfigConflictError`, `CliConfigValidationError` | Thrown by writers and stores: a stale version (`currentVersion`), late per-key errors |

### Constants

| Constant | Description |
|----------|-------------|
| `DefaultLibraryAuthor` | Default `ICliCommandAuthor` instance used when no author is specified |
| `DEFAULT_TAKE`, `MAX_TAKE` | Rows shown by default (50) and at most (500) |
| `CliEventPermissions` | The read permissions of the server events' audiences (`jobs:read`, `users:read`, ...) |
| `CliConfigPermissions` | `config:read`, `config:write` |
| `CLI_CONFIG_CHANGED_EVENT`, `CLI_CONFIG_AUDIT_EVENT` | `config:changed` (event, audience `config:read`), `config.update` (audit) |
| `CONSOLE_INSTALL_PERMISSION` | `console:install`: install Console plugins from the plugin store (`dashboard:install`, its old name, is equivalent) |
| `CONSOLE_EXTENSION_GROUPS`, `CONSOLE_MODULES_PREFIX` | The navigation groups of a Console page; `/qcli/modules`, where module files are served |
| `CONSOLE_MODULE_PACKAGE_PREFIX`, `LEGACY_CONSOLE_MODULE_PACKAGE_PREFIX` | `@qodalis/console-module-` and the old `@qodalis/cli-dashboard-module-` |

### Data explorer service and SQL parameters

| Name | Description |
|---|---|
| `ICliDataExplorerService`, `DATA_EXPLORER_SERVICE` (`'data-explorer'`) | What the server shares with plugins (`context.services.get('data-explorer')`): `sources()` (name, language, `dialect?`, `readOnly`, description), `schema(name)`, read-only `execute({ source, query, parameters?, maxRows?, timeoutMs?, signal?, caller?, origin? })` through the API's executor (policy, read-only check, masking, row cap, audit with `origin`), `canQuery(caller, source)`. See the [data explorer plugin](../../plugins/data-explorer/README.md#plugins-the-data-explorer-service) |
| `DataExplorerDialect` | `'postgres' \| 'mssql' \| 'mysql' \| 'sqlite'`: the optional `dialect` of a source's options and info |
| `bindNamedParameters(query, parameters, style)` | `@name` parameters of a SQL query bound for a driver: `'dollar'` (`$1`, Postgres), `'question'` (`?`, MySQL), `'named'` (`@name` kept, `values` by name; SQL Server, SQLite). Skips strings, quoted names and comments; `@@x` stays; arrays expand (empty: `NULL`); throws `MissingParameterError` (`code: 'missing_parameter'`) for a name without a value |
| `hasParameters(parameters)` | Whether there is anything to bind (a query without parameters is not rewritten) |

### Functions

| Function | Description |
|----------|-------------|
| `formatCell(type, value)` | A raw cell as plain text by column type (`1.5 MB`, `5m 3s`, `yes`, `a, b`); the same on every server |
| `downgradeOutput(block)`, `downgradeSequence(blocks)`, `collectOutputBlocks(blocks)` | A v2 block as v1 blocks; what a v1 client receives for a sequence; what `/execute` returns to a v2 client |
| `renderOutputText(outputs)` | Blocks as plain text (the MCP text, the derived `handleAsync`) |
| `col.*`, `span(text, style)`, `icon(name)`, `columnKey(title)` | Column, span and icon helpers; a column's default key is its title in camelCase |
| `runCliOutputMethod(fn, out)`, `hasOutputMethod(processor)` | Runs an output method (exit code; `CliPromptUnavailableError` -> exit 1 and its text); whether a processor has one |
| `pruneAudit(store, before)` | Deletes the audit entries recorded before `before` (`store.prune`); 0 for a store that keeps everything |
| `cliEventPatternMatches(type, pattern)` | `*` matches everything, `ns:*` every type starting with `ns:`, else exact |
| `toCliEventMessage(event)` | The flat wire message `{ type, timestamp, ...data }` |
| `cliEventBusFromBroadcast(fn)`, `resolveCliEventBus(busOrFn)` | A bus over a raw broadcast function (for plugins built with one) |
| `validateCliConfigValue(entry, value)` | The error message of a new value (type and `validation` rules), or undefined; the same rules on every server |
| `parseCliConfigInput(type, text)` | A value typed in the terminal as the entry's type (numbers, booleans, `a,b` lists, JSON) |
| `parseCliConfigDuration(text)`, `formatCliConfigDuration(ms)` | `30m` ↔ 1800000 (`ms`, `s`, `m`, `h`, `d`) |
| `createCustomConfigProvider(options?)` | The `custom` provider: one free key/value section (`store` option: its own store) |
| `cliConfigContext(caller?, via?)`, `hasCliPermission(granted, required)` | A context from a caller's permissions (no caller: everything allowed); wildcard permission matching |
| `normalizePluginVersion(v)`, `parsePluginVersion(v)`, `comparePluginVersions(a, b)` | Plugin versions on every platform (`1.0.0b35` -> `1.0.0-beta.35`), semver precedence |
| `validateConsoleExtension(ext)` | A checked copy of a Console extension (throws `invalid Console extension: <reason>`) |
| `findConsoleModule(dir, pkg, require?)`, `consoleModulePage(dir, info)`, `resolveConsoleModulePage(dir, found, info)`, `consoleModuleIdentity(dir)` | A plugin's Console page: its build (the `console/` copy next to the plugin, else the npm package under either name), served with cache-busting URLs |
| `officialConsoleModuleId(name)`, `consoleModulePackageNames(id)` | `jobs` from `@qodalis/console-module-jobs` or `@qodalis/cli-dashboard-module-jobs`; both names of an official module, the new one first |
| `canonicalCliPermission(p)`, `equivalentCliPermissions(p)`, `withCliPermissionAliases(list)` | Renamed permissions: `dashboard:install` is `console:install` (also `dashboard:*` / `console:*`); every name of a permission; a list with the new names added |
| `parsePluginVersionRange(r)`, `satisfiesPluginVersionRange(v, r)` | The plugin range grammar (`*`, `>=1.2 <2`, `^1.2`, `~1.2`, `1.2.3`, `1.2`); a comparator without a prerelease tag compares the release only |
| `normalizePluginDependencies(...sources)`, `pluginIdOfPackage(pkg)` | Declarations merged field by field (the entry's `plugin` over the package's `qodalis`), a host package's plugin id |
| `resolvePluginDependencies(plugins, host)`, `pluginDependenciesAtLoad(deps, isLoaded, isHost)` | The load order with dependencies (static check, cycles, effective order, stable topological sort) and the check before a plugin loads; pure, the same on the Python and .NET servers |

### Deprecated names

The admin UI was the "dashboard" before it became the **Qodalis Console**. The old names stay exported as deprecated
aliases of the new ones and work as before: `CliDashboardExtension`, `DASHBOARD_EXTENSION_GROUPS`,
`validateDashboardExtension`, `CliDashboardModulePage`, `CliDashboardModuleInfo`, `DASHBOARD_MODULES_PREFIX`,
`dashboardModuleIdentity`, `dashboardModulePage`, `resolveDashboardModulePage`, `DASHBOARD_INSTALL_PERMISSION`, and
`findDashboardModule` (which still looks for the copy in a `dashboard/` folder next to the plugin).
`CliPluginBuilder` has both `addConsoleExtension` and `addDashboardExtension`.

### `CliCommandProcessor` Members

| Member | Type | Default | Description |
|--------|------|---------|-------------|
| `command` | `string` | *(abstract)* | The command name users type to invoke this processor |
| `description` | `string` | *(abstract)* | Human-readable description shown in help |
| `author` | `ICliCommandAuthor` | `DefaultLibraryAuthor` | Author metadata |
| `version` | `string` | `'1.0.0'` | Processor version |
| `allowUnlistedCommands` | `boolean?` | `undefined` | Accept sub-commands not in `processors` list |
| `valueRequired` | `boolean?` | `undefined` | Whether a positional value argument is required |
| `processors` | `ICliCommandProcessor[]?` | `undefined` | Nested sub-command processors |
| `parameters` | `ICliCommandParameterDescriptor[]?` | `undefined` | Declared parameters for autocompletion and validation |
| `handleOutputAsync(command, out, signal?)` | method | none | Write output v2 to `out`; return the exit code (nothing = 0) |
| `handleAsync(command)` | method | from `handleOutputAsync` | Execute the command, return result string (the plain text of the v1 blocks when only `handleOutputAsync` is written) |

## Config providers

The server's configuration is read and changed through providers (the Qodalis Console's Config page, the server's
`config` command and the `config_*` MCP tools). A plugin brings its settings like this:

```typescript
import { CliStoredConfigProvider, ICliModule } from '@qodalis/cli-server-abstractions';

const settings = new CliStoredConfigProvider({
    id: 'weather',
    title: 'Weather',
    sections: [{
        id: 'api',
        settings: [
            { key: 'units', type: 'enum', default: 'metric', validation: { options: ['metric', 'imperial'] }, apply: (v) => (client.units = v as string) },
            { key: 'apiKey', type: 'secret', apply: (v) => client.setKey(v as string | null) },
            { key: 'cacheFor', type: 'duration', default: '10m', validation: { min: 60_000 } },
        ],
    }],
});

export const weatherModule: ICliModule = { name: 'weather', version: '1.0.0', description: 'Weather', author, processors, configProviders: [settings] };
```

Secrets are never returned by the server (only `isSet`); `null` resets a setting to its default. The JSON, the
validation rules, permissions, audit and events are described in the
[server README](https://github.com/qodalis-solutions/cli-server-node#config-providers).

## License

MIT
