# Server commands on output v2: the reference

Every server command of cli-server-node writes output v2 through `handleOutputAsync(command, out)` (spec:
`web-cli/docs/superpowers/specs/2026-12-03-server-output-v2-design.md`; the API: `packages/abstractions/src/cli-output.ts`).
This file says, for every command converted or added in the second pass, exactly what it writes: the blocks in order,
column titles, keys, types and tones, texts, actions, prompts and exit codes, so that the Python and .NET servers can
write the same output without reading the TypeScript. The first pass (`admin status`, `admin plugins list|deps|installed`,
`admin restart`, `config`, `notifications`, `databases`) is described in the commits and the code's doc comments; where
this pass changed one of them it is listed here.

## Shared rules

- Column helpers: without a key, a column's key is its title in camelCase (`'Last run'` -> `lastRun`, `'Update with'`
  -> `updateWith`). Tables carry `headers` (the titles), `rows` (raw values) and `columns` (`{ key, title, type,
  tones? }`); `rowCommands` (one command or null per row) when stated.
- Typed values are raw: `datetime` an ISO 8601 string, `duration` milliseconds, `bytes` a byte count, `number` a number,
  `bool` a boolean, `tags` an array of strings, `status` the status word (its tone from `tones`).
- A v1 client (and MCP) gets the downgrade: tables `a | b` lines, key-values `Key: value` lines, headings as text,
  callouts `Title: value` (style by tone: tip/info -> info, warning -> warning, danger -> error, success -> success),
  actions as a list `Label: command`, a progress only when done, as its final label.
- `--json` stays byte for byte what it was: one text block `JSON.stringify(payload, null, 2)`, exit 0.
- Errors: one text block with style `error` whose value starts with `Error: `, exit code 1.
- Confirms: a `confirm` prompt; `--yes` (and `-y`) answers yes. Without a default, a request that cannot answer
  (`/execute`, MCP, jobs) ends with the error `This command needs an answer (<question>). Run it in an interactive
  terminal, or pass --yes`, exit 1, nothing changed. Declined: an info line `Not <done>.`, exit 0.
- Visible text says "plugin store", never "marketplace" (identifiers and routes keep it).

## Commands that exist only in Node, or are new in this pass

- New in this pass (Python and .NET must add them): `admin plugins show`, `admin plugins info`, `admin updates`,
  `admin updates check`, `admin console config`, `admin console info --store`, `--dry-run` with the plan and the
  confirms of `admin plugins install|update|remove`, the confirms of `admin plugins disable` and `admin console remove`,
  `--json` of `admin plugins enable|disable|install|update|remove` and `admin console install|update|remove`.
- Every other command in this file exists in all three servers (the aws, docs, portal, public-api and weather plugins,
  `http`, and the core/demo processors).

## Contents

- [admin plugin](#admin-plugin)
- [aws plugin](#aws-plugin)
- [Documentation, portal, public API](#documentation-portal-public-api)
- [weather plugin](#weather-plugin)
- [docker plugin](#docker-plugin)
- [http](#http)
- [Core and demo processors](#core-and-demo-processors)

## admin plugin

Source: `plugins/admin/commands/` (`admin-command.ts`, `admin-plugin-show-command.ts`, `admin-server-plugins-command.ts`,
`admin-console-command.ts`, `admin-updates-command.ts`, shared pieces in `admin-output.ts`). Every `admin` sub-command needs
`admin:access` on a protected server (on the root command).

Node only: the commands marked **new** below are new in this pass in Node; the Python and .NET admin plugins have
`admin plugins list|enable|disable|deps|search|installed|install|update|remove`, `admin clients|logs` and `admin console
list|search|info|install|update|remove` already (convert them to this output) and must ADD: `admin plugins show`,
`admin plugins info`, `--dry-run`/the plan/the confirms of `install|update|remove`, `--json` of `install|update|remove`
and `enable|disable`, `admin updates [check]`, `admin console config`, `admin console info --store`.

### Conventions of this section

- "the plugin store" is the marketplace in every visible text; identifiers and routes keep `marketplace`.
- `--json` prints one `text` block (no style) holding `JSON.stringify(x, null, 2)` of the route's payload, exit 0, for
  v1 and v2 clients alike. Where `--json` is new it says so.
- **Store refusal** (`ConsoleMarketplaceError`, the error the store routes answer with 4xx): ONE error text
  `Error: <message>`, followed by one line `  <key>: <message>` per entry of `errors` (setting validation), then the
  hint line when one applies; lines joined with `\n`; exit 1. When the call ran under a progress (install, update),
  the same text is the progress's failed label instead (see Progress), no separate error block.
- **Progress**: `progress` block `{ id: 'progress-1', label: '<running label>' }` sent first, then the same id with
  `{ label: '<final label>', done: true }` (success) or `{ label: '<refusal text>', done: true, tone: 'error' }`. A v1
  client (and MCP) sees only the final label as a text line (style success, or error when failed); `/execute` for a v2
  client returns only the final block at the position of the first. `--json` never shows a progress.
- **Confirm**: a `confirm` prompt; `--yes` (alias `-y`) answers yes without asking (`-y` and `--yes=true` too).
  - "no default": a request that cannot answer prompts (`/execute`, MCP, jobs) without `--yes` ends with ONE error text
    `This command needs an answer (<question>). Run it in an interactive terminal, or pass --yes`, exit 1, nothing done
    (the blocks written before the prompt stay in the output).
  - "default yes": the prompt is sent with `default: true`; a request that cannot answer goes ahead as if answered yes.
  - Declined (or cancelled): `info` "Not <done>." (exact text per command), exit 0.
- **Restart callout**: `callout` tone `warning`, title `Restart required`, value
  `Restart the server to apply it: admin restart (or the Console).`; the action `Restart` -> `admin restart` is
  added only when the server has a restart service (the `admin restart` command exists).
- Store status of a plugin (search, info), column/entry type `status` with tones
  `{ installed: success, 'update available': warning, installable: info, blocked: error, 'in code': muted }`:
  - added in code (`installed.source == 'code'`): status `in code`, detail `added in code[ <version>][, newer version in the plugin store]`
  - installed from the store: status `update available` when `updateAvailable`, else `installed`; detail `installed <version>`
  - else `installable` (detail empty) when `allowed`, else `blocked` (detail = `blockedReason`, server plugins add ` (<autoInstallReason>)` when set)
  - Console plugins append `needs server plugin <serverPackage>` to the detail (after `; ` when the detail is not
    empty) when `requires` is set and `requires.installed` is false.
- Plugin status tones (`PLUGIN_STATUS_TONES`): `{ loaded: success, pending: warning, needs-configuration: warning,
  needs-dependencies: warning, failed: error, skipped: muted, removed: muted, disabled: muted }`.
- Module tones: `{ enabled: success, disabled: muted }`.
- Sources are shown as `plugin store` for `marketplace`, else as they are (`code`, `host`); `-` when unknown.

### `admin clients`
Arguments: `--json`.
--json: unchanged; the clients `[{ id, type, connectedAt, remoteAddress }]`.
Blocks, in order:
1. `text` style info "<n> client(s)"
2. `table`: ID (`id`, text), Type (`type`, text), Connected (`connected`, datetime: `connectedAt` ISO), Address (`address`, text: `remoteAddress`, `-` when empty)
Empty: `info` "No WebSocket clients connected.", exit 0.
Exit codes: 0.
Behaviour change: the timestamps are ISO in v1 text (were `2026-11-25 10:00:00`), the columns are `a | b` in v1 text.

### `admin logs`
Permission: also `logs:read`.
Arguments: `--level` (comma-separated debug, info, warn, error; `warning` = warn), `--search`, `--service`, `--since` (30s, 5m, 1h, 7d or ISO 8601), `--limit`/`-n` (1-1000, default 50), `--json`.
--json: unchanged; `{ entries, total }`.
Blocks, in order:
1. `text` style info "Last <shown> of <total> entries" (only when more entries match than are shown)
2. `table`: Time (`time`, datetime: the entry's ISO timestamp), Level (`level`, status, tones `{ DEBUG: muted, INFO: info, WARN: warning, ERROR: error }`, the level in upper case as stored), Source (`source`, text, `-` when none), Message (`message`, text); the newest `limit` matching entries, oldest first.
Empty: `info` "No log entries match.", exit 0.
Errors (one error text, exit 1), unchanged wording:
- "Error: --limit must be a whole number from 1 to 1000"
- "Error: --<name> needs a value" (level, search, service, since without a value)
- "Error: unknown level <a, b> (debug, info, warn, error)"
- "Error: <QueryError message>" for `--since` (e.g. `--since must be a duration (30s, 5m, 1h, 7d) or an ISO 8601 date`, `--since must be more than 0`, `--since is in the future`)
Behaviour change: was one text of lines `2026-11-25 10:01:12 WARN  [jobs] message`; now a table. Errors exit 1 (were exit 0 text).

### `admin plugins`, `admin plugins list` (alias `ls`)
(converted in the first pass; changed here) rowCommands: `admin plugins show <id>` per row. Everything else as before:
table ID, Name, Version, Status (status, module tones), Commands (number); `--json` the modules.

### `admin plugins show <id>` (alias `get`) — new
Parity with: `GET /plugins/{id}` (the module), `GET /plugins/installed` and `GET /server/marketplace/installed` (the plugin's install record and status).
Arguments: one positional `<id>` (a module id, a plugin id, or a package name; case-insensitive for ids); `--json`.
Lookup: `module` = the command module with that id (registry, case-insensitive); `plugin` = this start's plugin state (`serverPlugins.states()`) whose `name` equals the id (case-insensitive) or whose `package` equals it, else (when a module was found) the state named like the module id; `installed` = the plugin store install record whose `name` equals the id (case-insensitive), whose `package` equals it, or named like `plugin`, as the `/server/marketplace/installed` view (status `pending`, `removed` ... included).
--json (new): `{ "module": <module or null>, "plugin": <state or null>, "installed": <installed view or null> }`.
Derived values: name = plugin.name ?? installed.name ?? module.id; version = installed.version ?? plugin.version ?? module.version; status = installed.status ?? plugin.status; settings = installed.settings ?? plugin.settings (the config provider id); missing = installed.missing ?? plugin.missing; error = installed.error ?? plugin.error; dependents = installed.dependents ?? plugin.dependents ?? (the dependency graph's plugins that require it, not optional); requires = `<id> <range>` joined with `, ` from installed.requires ?? plugin.requires.
Blocks, in order:
1. `heading` "<name>[ <version>]" (level 1, icon `plug`)
2. `key-value`, entries in this order, each only when stated:
   - Title (text) = installed.title, when installed and title != name; else Name (text) = module.name when a module exists and its name != name
   - Status (status, plugin status tones) when status is known
   - Source (text): `plugin store` when installed, else plugin.source, else the graph node's source, else `code` (shown through the source rule)
   - Package (text) when installed or plugin has one (installed.package first)
   - Module (status, module tones) `enabled`|`disabled` when a module exists
   - Commands (tags: the module's command names) when a module exists
   - Author (text) when the module has one
   - Description (text) = installed.description ?? module.description, when not empty
   - Settings (text): `config get <settings>`, or `none`
   - Requires (text) when not empty
   - Required by (text): dependents joined with `, `, or `none`
   - Installed (datetime: installedAt), By (text: installedBy or `-`) when installed; Running (text: loadedVersion) when installed and the loaded version differs from the installed one
   - Error (text) when there is one
3. at most one callout, by status:
   - `needs-configuration`: tone warning, title `Needs configuration`, value `<name> loaded without its commands: <missing joined with ', ' or 'its required settings'> need a value. Save them (config set <settings>.<section>.<key> <value>), then restart the server.` (without a settings provider the parenthesis reads `(config set)`)
   - `needs-dependencies`: tone warning, title `Needs other plugins`, value `A plugin it requires is missing, incompatible or did not load: admin plugins deps <name> shows which.`
   - `failed`: tone danger, title `Failed to load`, value the error, or `The last start could not load it.`
   - `pending`: tone warning, title `Restart required`, value `Installed or updated: <version> runs after a restart (admin restart, or the Console).`
   - `removed`: tone warning, title `Restart required`, value `Removed: it runs until the server restarts (admin restart, or the Console).`
4. `actions` (only when there is at least one), in this order:
   - Configure -> `config get <settings>` (when settings)
   - Disable (tone warning) -> `admin plugins disable <module id>` when the module is enabled, or Enable -> `admin plugins enable <module id>` when disabled (never for the module `admin`)
   - Dependencies -> `admin plugins deps <name>` (when the graph has the plugin, or it requires something, or something requires it)
   - Restart -> `admin restart` (status needs-configuration, pending or removed, and the server has a restart service)
   - Remove (tone error) -> `admin plugins remove <installed.name>` (installed from the store and not `removed`)
Errors (exit 1):
- "Error: name one plugin: admin plugins show <id>" (not exactly one positional)
- "Error: unknown plugin: <id> (admin plugins lists the command modules, admin plugins installed the plugins from the plugin store)"
Example (v1 plain), a module without a plugin entry:
```
weather 2.0.0
Source: code
Module: enabled
Commands: forecast
Author: <author>
Description: Weather
Settings: none
Required by: none
Disable: admin plugins disable weather
```

### `admin plugins enable <id>`, `admin plugins disable <id>`
Parity with: `POST /plugins/{id}/toggle` (idempotent here).
Arguments: one positional `<id>`; `--json` (new); disable also `--yes`/`-y` (new).
--json (new): the module after the call plus `changed`: `{ ...module, "changed": true|false }`.
Prompts: disable only, when the module is currently enabled: confirm "Disable <id>? Its <n> command is refused until it is enabled again." (n = 1) / "Disable <id>? Its <n> commands are refused until it is enabled again." (n != 1); no default. Declined: `info` "Not disabled.", exit 0. Not asked when already disabled.
Blocks: `text` style success "Enabled <id> (<n> command)." / "Enabled <id> (<n> commands)." (Disabled likewise), or `info` "<id> is already enabled." / "<id> is already disabled.". `<id>` is the module's id (lower case).
Errors (exit 1): "Error: name one module: admin plugins <enable|disable> <id> (admin plugins lists them)", "Error: unknown module: <id> (admin plugins lists them)", "Error: the admin module cannot be disabled from the terminal: it would disable this command".
Behaviour change: disable asks first (scripts and MCP need `--yes`); the messages are styled (success / info) and errors exit 1 (were exit 0 text).

### `admin plugins search [<query>]`
Arguments: query (positionals joined with a space), `--platform this|all|node|python|dotnet`, `--json`. Page size 50.
--json: unchanged; the store's search result.
Blocks:
1. `table`: Plugin (`plugin`, text: name), Package (`package`, text: this server's package, or `(not for node)` — the server's platform name: `node`, `python`, `dotnet`), Version (`version`, text: the platform's latest, null when none), Platforms (`platforms`, tags: this server's platform first when the plugin has a package for it, then `otherPlatforms` in their order), Publisher (`publisher`, text, null when none), Verified (`verified`, bool), Status (`status`, status, store status tones), Detail (`detail`, text); rowCommands `admin plugins info <name>`.
2. `text` style info "<shown> of <total> shown" (only when total > shown)
Empty: `info` "No server plugins match \"<query>\"." (with a query) or "The plugin store lists no server plugins.", exit 0.
Errors: store refusal (e.g. "Error: invalid platform: java (this, all, node, python, dotnet)", "Error: plugin store unreachable").
Behaviour change: publisher `(verified)` became the Verified column; the status `installed 1.0.0, update available` became Status `update available` + Detail `installed 1.0.0`; `blocked: <reason>` became Status `blocked` + Detail `<reason>`.

### `admin plugins info <name>` — new
Parity with: `GET /server/marketplace/plugins/{name}`.
Arguments: one positional; `--json` (the route's payload).
Blocks, in order:
1. `heading` "<title or name>" (level 1, icon `plug`)
2. `key-value`: Plugin (text, name), Package (text, this platform's package or `(not for <platform>)`), Latest (text, the platform's latest or `-`), Installed (text: `<version or 'unknown version'>[ (added in code)]`, or `no`), Status (status, store status tones), Detail (text, only when not empty), Publisher (text or `-`), Verified (bool), Platforms (tags, as search), Description (text, only when set)
3. when this platform has versions (`versions` filtered to `platform` == this platform, a missing platform counts as this one): `heading` "Versions" (level 2), then `table`: Version (`version`, text), Published (`published`, datetime: `publishedAt` or null), Server (`server`, code: `serverRange` or null), Requires (`requires`, text: `<id> <range>` joined with `, `, empty when none), Allowed (`allowed`, bool: `allowed !== false`), Reason (`reason`, text: `blockedReason` or empty); in the store's order
4. `actions` (when any): Install -> `admin plugins install <name>` (not installed and allowed); when installed from the store: Update -> `admin plugins update <name>` (when `updateAvailable`), Show -> `admin plugins show <name>`, Remove (tone error) -> `admin plugins remove <name>`
Errors (exit 1): "Error: name one plugin: admin plugins info <name>", store refusal (e.g. `Error: not found: <name>`).

### `admin plugins installed`
(converted in the first pass; changed here)
Blocks, in order:
1. `text` style info "<n> server plugin(s) from <storeUrl> (install: <verified|listed|off>)"
2. `table` as before (Plugin, Package, Version, Update bool, Status status, Error, Installed datetime, By) plus rowCommands `admin plugins show <name>`
3. per plugin with status `needs-configuration`, in list order: `callout` warning, title `<name> needs configuration`, value as in `show` (`<name> loaded without its commands: ...`)
4. when some are `pending` or `removed`: `callout` warning, title `Restart required`, value `<names joined with ', '>: Restart the server to apply it: admin restart (or the Console).`
5. `actions` (when any), in order: `Update <name>` -> `admin plugins update <name>` per plugin with an update; `Configure <name>` -> `config get <settings>` per needs-configuration plugin with a settings provider; `Restart` -> `admin restart` (when step 4 applies and the server can restart)
Empty: unchanged info text.

### The plan (shared by install, update, remove)
Read from the same service as `GET /server/marketplace/plan?action=&name=&version=`. Table columns: Plugin (`plugin`, text), Action (`action`, status, tones `{ install: info, update: info, remove: warning, keep: success, capability: muted, optional: muted, 'requires it': warning, conflict: error }`), Version (`version`, text), From (`from`, text), Detail (`detail`, text). Rows in this order:
1. the plugin itself: `[plan.plugin.name, plan.action, plan.plugin.version, <installed version for update, else ''>, '']`
2. per `install` item: `[name, 'install', version, '', 'required by <requiredBy joined ", "> (<range>)']`
3. per `update` item: `[name, 'update', version, from ?? '', 'required by <...> (<range>)']`
4. per `satisfied`: `[name, 'keep', version, '', '<range>, <source>']` (source `plugin store` for marketplace, else `code`/`host`)
5. per `capabilities`: `[capability, 'capability', null, '', 'provided by <a, b>' or 'nobody provides it']`
6. per `optional`: `[name, 'optional', version ?? null, '', 'used (<range>)' when installed else 'not installed (<range>)']`
7. per `dependents`: `[name, 'requires it', version ?? null, '', range]`
8. per `conflicts`: `[id, 'conflict', found ?? null, '', message]`
"The plan involves others" = any of install, update, satisfied, capabilities, optional, dependents, conflicts is not empty.
The plan is read before the change; when reading it fails (store refusal), no plan is shown and the change itself runs
(and reports the refusal).

`--dry-run` (new, all three): the plan only, nothing changed:
- `--json`: the plan JSON (the route's payload); exit 0 when `ok`, else 1.
- else the plan table (always, even for the plugin alone), then when `ok`: `callout` tone info, title `The plan can be carried out`, value `Nothing was changed (--dry-run).`, exit 0; else `callout` tone danger, title `The plan cannot be carried out as is`, value = the conflict messages joined with `\n`, or (remove with dependents) `Installed plugins require it: <name (range), ...>; --force removes it anyway.`, or `The plugin store refuses it.`; exit 1.
- a refusal while reading the plan: store refusal, exit 1.

### `admin plugins install <name>[@version]`
Permission: also `plugins:install`.
Arguments: one positional (`name@version`, a scoped name keeps its leading `@`), `--no-deps`, `--dry-run` (new), `--yes`/`-y` (new), `--json` (new: the change result, no plan table, no progress).
Flow:
1. not exactly one positional: "Error: name one plugin: admin plugins install <name>[@version]", exit 1
2. `--no-deps --dry-run`: `info` "Installed alone (--no-deps): nothing else is installed with it. Nothing was changed (--dry-run).", exit 0. `--no-deps` otherwise skips the plan and the confirm.
3. `--dry-run`: see the plan.
4. plan read and `ok`: the plan table when the plan involves others (not with `--json`); then confirm (default yes) "Install <name>[ <version>][ with <n> other plugin(s)]?" (n = the plan's install items); declined: `info` "Not installed.", exit 0. Plan not ok or not readable: no table, no confirm (the install refuses and says why).
5. progress "Installing <positional as typed> ..." -> done "Installed <name>: <package>@<version>." or failed with the store refusal text; for a `dependency-conflict` refusal the hint line `Install it alone with --no-deps (it then waits for its dependencies).` is part of the text; exit 1 when refused.
6. `info` "With the plugins it requires: <name version, ...>." (when it installed others)
7. `info` "Not installed with it (--no-deps): <required ids, ...>." (with `--no-deps` when it requires some)
8. restart callout and the Restart action when `restartRequired`, else `info` "No restart needed: the server already runs this."
9. `actions` [Restart] when step 8 added it.
v1 plain of a plain install: `Installed weather: @qodalis/cli-server-plugin-weather@1.0.0.` / `Restart required: Restart the server to apply it: admin restart (or the Console).` / `Restart: admin restart`.

### `admin plugins update <name>[@version]`
Permission: also `plugins:install`.
Arguments: one positional, `--force`, `--dry-run` (new), `--yes`/`-y` (new), `--json` (new).
Flow: "Error: name one plugin: admin plugins update <name>[@version]" (exit 1); `--dry-run`: the plan. When the plan was read, the target version differs from the installed one and (`ok` or `--force`): the plan table (when it involves others, From = installed version) and confirm (default yes) "Update <name> from <installed> to <target>[ with <n> other plugin(s)]?" (n = install + update items); declined: `info` "Not updated.", exit 0. Then progress "Updating <positional> ..." -> done "Updated <name> from <previous> to <version>." or "<name> is already at <version>." (nothing after it), failed with the refusal (e.g. `Error: breaks dependents: site needs store ^1.0, not 2.0.0 (force to update anyway)`). Then as install steps 6, 8, 9.

### `admin plugins remove <name>` (alias `uninstall`)
Permission: also `plugins:install`.
Arguments: one positional, `--force` (also answers the confirm), `--dry-run` (new), `--yes`/`-y` (new), `--json` (new: the removed plugin).
Flow: "Error: name one plugin: admin plugins remove <name>" (exit 1); `--dry-run`: the plan. When the plan was read and (`ok` or `--force`): the plan table when it involves others (dependents), then confirm, no default: "Remove the server plugin <name>[ <version>]?"; declined: `info` "Not removed.", exit 0. Not installed (the plan cannot be read) or refused without `--force`: no confirm, the removal's refusal (e.g. `Error: not installed: weather`, `Error: has dependents: store require contacts (force to remove it anyway)`), exit 1. Then `text` style success "Removed <name> (<package>@<version>)." and the restart callout/action or "No restart needed: the server already runs this.".
Behaviour change: asks first; `/execute`, MCP and scripts need `--yes` (or `--force`).

### `admin updates` — new
Permission: also `updates:read` or `plugins:install` (checked on the caller like `GET /updates`; anyone on a server without sign-in). Registered only when the update checker exists (plugin store on and a fetch available).
Arguments: `--json` (`GET /updates` payload: the last result).
Refused: "Error: forbidden: missing permission updates:read", exit 1.
Blocks (the "updates result"), in order:
1. `key-value`: Last checked (datetime: `checkedAt`; or text `never` without a type), Updates (number: `count`), Checking (bool true; only while a check runs)
2. `callout` warning, title `The last check failed`, value = `error` (only when set)
3. items = serverPlugins, then consolePlugins, then codePlugins, then the server package when `server.updateAvailable`. When there are items: `table` Kind (`kind`, text: `server plugin` for kind server, `Console plugin` for kind dashboard, `server` for kind core), Name (`name`, text), Package (`package`, text), Current (`current`, text, null when unknown), Latest (`latest`, text), Update with (`updateWith`, code: `admin plugins update <name>` (kind server) / `admin console update <name>` (kind dashboard) when `canUpdate` and source `marketplace`; else `install.node` (this platform's install line); else `reason`; else `update in code`); rowCommands: the update command, or null. Without items: `text` style success "Everything is up to date." when `checkedAt` is set, else `info` "Not checked yet: admin updates check asks the plugin store now."
4. `actions`: Check now -> `admin updates check`
Exit 0.

### `admin updates check` — new
Parity with: `POST /updates/check`. Same permission and refusal.
Blocks: progress "Checking for updates ..." -> done "Checked." (failed: "Error: <message>", exit 1), then the updates result (as `admin updates`). `--json`: the new result, no progress (a failure is one error text "Error: <message>", exit 1).

### `admin console`, `admin console list` (alias `ls`)
Arguments: `--json` (unchanged: the installed plugins).
Blocks: `text` info "<n> Console plugin(s) from <storeUrl> (install: <policy>)"; `table` ID (`id`, text: page id), Package (`package`, text), Version (`version`, text), Update (`update`, bool: update available), Installed (`installed`, datetime), By (`by`, text, `-` when empty); rowCommands `admin console info <name>`; `actions` `Update <name>` -> `admin console update <name>` per plugin with an update (when any).
Empty: `info` "No Console plugins installed (plugin store <url>, install: <policy>; admin console search <query> finds some).".
Errors: store refusal.
Behaviour change: `1.0.0 (update available)` became Version + Update; times are ISO in v1 text.

### `admin console search [<query>]`
Arguments: query, `--json` (unchanged). Page size 50.
Blocks: `table` Package (`package`, text), Version (`version`, text: `version ?? latest`, null), Publisher (`publisher`, text, null), Verified (`verified`, bool), Status (`status`, status, store status tones), Detail (`detail`, text); rowCommands `admin console info <name> --store`; `info` "<shown> of <total> shown" when more.
Empty: `info` "No Console plugins match \"<query>\"." / "The plugin store lists no Console plugins.".
Errors: store refusal (e.g. "Error: plugin store unreachable").

### `admin console info <name>`
Arguments: one positional, `--store` (new), `--json` (unchanged for the installed info; with `--store` the route `GET /console/marketplace/plugins/{name}` payload).
Installed (without `--store`):
1. `heading` "<name>@<version>" (icon `plug`)
2. `key-value`: Page (text `<title> (/x/<id>)`), Installed (datetime), By (text or `-`), Files (tags: `<file> (<size> bytes)` each), Settings (text `none`, only when it has no settings)
3. with settings: `heading` "Settings (version <configVersion>)" (level 2); `table` Key (`key`, code), Value (`value`, text), Type (`type`, text), Default (`default`, text), Rule (`rule`, text), Changed (`changed`, bool: not the default); `text` info "Change one: config set console-plugins.<id>.<key> <value>"
4. `actions`: Settings -> `admin console config <name>` (with settings), Update -> `admin console update <name>`, Remove (tone error) -> `admin console remove <name>`
Values: strings as they are, other values as JSON, null/absent `(none)`. Rule: `required`, `min <n>`, `max <n>`, `pattern <p>`, `one of <a, b>` joined with `; ` (empty when none).
`--store`: `heading` "<title or name>" (icon `plug`); `key-value` Package, Latest (text or `-`), Installed (as `admin plugins info`), Status (status, store status tones), Detail (when not empty), Publisher (or `-`), Verified (bool); when it has versions: `heading` "Versions" (level 2) and `table` Version (text), Published (datetime or null), Allowed (bool), Reason (text); `actions` Install -> `admin console install <name>` when not installed and allowed.
Errors (exit 1): "Error: name one package: admin console info <name>", store refusal ("Error: not installed: <name>", "Error: invalid package name").
Behaviour change: the indented text and the `*` marker became a key-value, a heading and a table with a Changed column.

### `admin console config <name>` (alias `settings`) — new
Parity with: `GET /console/marketplace/installed/{name}/config`.
Arguments: one positional, `--json` (the route's payload `{ values, version }`).
Blocks: `heading` "<name> settings" (icon `key`); the settings table (as `info`); `callout` info, title `Changing them`, value `They live in the config provider console-plugins, section <id> (version <configVersion>): config set console-plugins.<id>.<key> <value> changes one, config reset console-plugins.<id>.<key> restores its default.`; `actions` Show in config -> `config get console-plugins.<id>`, Change -> `config set console-plugins.<id>.<first key> <value>`.
No settings: `info` "<name> has no settings.", exit 0.
Errors (exit 1): "Error: name one package: admin console config <name>", store refusal ("Error: not installed: <name>").

### `admin console install <name>[@version]`
Permission: also `console:install`.
Arguments: one positional, `--config '<json object>'`, `--json` (new: the installed plugin, no progress).
Flow: "Error: name one package: admin console install <name>[@version]" (exit 1); a bad `--config`: "Error: invalid --config: use a JSON object, e.g. --config '{\"key\":\"value\"}'" (exit 1, before any progress); progress "Installing <positional> ..." -> done `Installed <name>@<version>: the Console page "<title>" (/x/<id>).`, failed with the refusal (validation: `Error: validation failed` + `  <key>: <message>` lines); `callout` warning, title `Warning`, value = the warnings joined with `\n` (when any); `actions` Settings -> `admin console config <name>` (when it has settings), Info -> `admin console info <name>`.
Behaviour change: `Warning: <w>` lines became one callout (v1 text `Warning: <w>`, same for one warning); `Its settings: admin console info <name>` became the actions.

### `admin console update <name>`
Permission: also `console:install`.
Arguments: one positional, `--config`, `--json` (new: the route's payload `{ ...plugin, configDropped, warnings? }`, no progress).
Flow: name check ("Error: name one package: admin console update <name>"), `--config` check, progress "Updating <name> ..." -> done "Updated <name> from <previous> to <version>." or "<name> is already at <version>, the newest version." (+ " Its settings were changed." when `--config` had keys; nothing after it); refusal as failed progress. When updated: `callout` warning (no title) "Settings dropped (the new version no longer accepts them): <keys, ...>" (when any); the warnings callout; `actions` Settings -> `admin console config <name>` (when it has settings).

### `admin console remove <name>` (alias `uninstall`)
Permission: also `console:install`.
Arguments: one positional, `--yes`/`-y` (new), `--json` (new: the removed plugin).
Flow: "Error: name one package: admin console remove <name>" (exit 1); when installed: confirm, no default, "Remove the Console plugin <name>@<version> (the page <id>) and its settings?"; declined: `info` "Not removed.", exit 0. Not installed: no confirm, the refusal "Error: not installed: <name>" (exit 1). Then `text` style success "Removed <name>@<version> (the page <id>).".
Behaviour change: asks first; scripts and MCP need `--yes`.

### `admin plugins deps`
(converted in the first pass; changed here) the Source entry shows `plugin store` for `marketplace`.

## aws plugin

The Python (`plugins/aws/qodalis_cli_aws`) and .NET (`plugins/aws`) servers have the same aws plugin with the same
command tree, so every command below is "Node only: no". Sources are under `plugins/aws/src/` of cli-server-node;
the shared helpers are in `utils/output-helpers.ts`.

Conventions for every aws command (stated once, referenced below):

- **`--output` (alias `-o`)**: `json`, `text` or `table`; anything else (also the old default `list` of
  `dynamodb tables` and `sqs list`) means `table`. Only the list commands that declare it read it.
  - `json`: exactly one `json` block whose `value` is the raw SDK objects (same object as before, so the v1 text,
    `JSON.stringify(value, null, 2)`, is byte-identical). No progress block.
  - `text` of a table command: exactly one `text` block (no style): the OLD string rows (with the old placeholders
    `(unknown)`, `(none)`, `(not started)` and the old date formats) cells joined with `\t`, rows with `\n`. No
    progress block.
  - `text` of a list command (`s3 ls` buckets, `dynamodb tables`, `sqs list`, `sns topics`): one `list` block with
    the old items. No progress block.
  - `table` (default): the blocks described per command.
- **Progress**: in the default format every AWS call is wrapped in `progress` id `progress-1`, label as given per
  command; on success it ends `done: true`; on an SDK error it ends `done: true, tone: error` and the error text
  follows. A v1 client sees the done progress as a success text with the label (so the v1 plain text starts with
  the label line, e.g. `Listing buckets ...`). With `--output json|text` there is no progress.
- **AWS errors**: an exception from the SDK call -> `text` style error `Error: <prefix>: <err.message>` (prefix per
  command), exit 1. Validation errors are `Error: <old message>`, exit 1, before any AWS call.
- **Empty lists**: `info` "<text>" (style info; was style warning), exit 0, in every format.
- **Destructive commands** (`s3 rm`, `s3 rb`, `ec2 stop`, `sqs purge`): new boolean parameter `yes`, alias `y`
  ("... without asking"). Order: validation -> `--dry-run` (warning, exit 0, no prompt) -> confirm -> AWS call.
  Confirm: `--yes` or `-y` (true or "true") answers yes; otherwise `confirm` prompt (no default) with flag `yes`;
  declined or cancelled -> `info` "Not <done>.", exit 0, no AWS call; not interactive without the flag -> the
  framework writes `text` style error `This command needs an answer (<Question>). Run it in an interactive terminal,
  or pass --yes`, exit 1. No aws command had a `--force`.
- **Not destructive (no confirm)**: `s3 cp`, `s3 mb`, `ec2 start`, `ec2 reboot`, `lambda invoke`, `sqs send`,
  `sqs receive` (it only hides the messages for the visibility timeout), `sns publish`, `configure set`.
- **Status tones** (one rule: healthy success, in transition warning, failed error, stopped/inactive muted):
  - EC2 instance state: `running` success; `pending`, `stopping`, `shutting-down` warning; `stopped` muted;
    `terminated` error.
  - ECS cluster status: `ACTIVE` success; `PROVISIONING`, `DEPROVISIONING` warning; `FAILED` error; `INACTIVE` muted.
  - ECS service status: `ACTIVE` success; `DRAINING` warning; `INACTIVE` muted.
  - ECS task lastStatus: `RUNNING` success; `PROVISIONING`, `PENDING`, `ACTIVATING`, `DEACTIVATING`, `STOPPING`,
    `DEPROVISIONING` warning; `STOPPED` muted.
  - CloudWatch alarm StateValue: `OK` success; `ALARM` error; `INSUFFICIENT_DATA` muted.
  - DynamoDB TableStatus: `ACTIVE` success; `CREATING`, `UPDATING`, `DELETING`, `ARCHIVING` warning;
    `INACCESSIBLE_ENCRYPTION_CREDENTIALS` error; `ARCHIVED` muted.
- **Dates** are ISO 8601 with milliseconds and `Z` (`Date.toISOString()`); Lambda's `LastModified`
  (`2024-01-15T10:00:00.000+0000`) is parsed (`+0000` read as `+00:00`) and re-emitted as ISO; an unparseable
  string is passed through; missing is `null`.
- Unknown cells are `null` in typed tables (the old `(unknown)`/`(none)` placeholders remain only in `--output text`
  and in the key-value texts named below).
- **Parent commands** (`aws`, `aws configure`, `aws s3`, `aws ec2`, `aws ec2 sg`, `aws lambda`, `aws cloudwatch`,
  `aws sns`, `aws sqs`, `aws ecs`, `aws dynamodb`, `aws iam`) run alone: see `aws`.

### `aws`
Source: `plugins/aws/src/aws-command-processor.ts` (`AwsCommandProcessor`). Node only: no.
Arguments: none.
--json: none.
Blocks, in order:
1. `heading` "AWS cloud resource management" (no level, icon `server`)
2. `table`: columns Command (`command`, code), Description (`description`, text); one row per sub-command in this
   order: configure, status, s3, ec2, lambda, cloudwatch, sns, sqs, ecs, dynamodb, iam (description = the
   sub-command's description); rowCommands `aws <sub>` for every row whose sub-command does not require a value
   (`valueRequired`), `null` otherwise.
Exit codes: 0.
Behaviour change: printed nothing before; now lists the sub-commands.
The same two blocks for every parent run alone, with its own description, sub-commands (in declaration order) and
path: `aws configure` "Manage AWS credentials and configuration" (set, get, profiles); `aws s3` "Amazon S3
operations — list, copy, remove objects and buckets" (ls, cp, rm, mb, rb, presign; only `ls` has a rowCommand);
`aws ec2` "Amazon EC2 operations — manage instances and security groups" (list, describe, start, stop, reboot, sg);
`aws ec2 sg` "EC2 security group operations" (list); `aws lambda` "AWS Lambda operations — list, invoke, and view
logs"; `aws cloudwatch` "Amazon CloudWatch — alarms, logs, and metrics"; `aws sns` "AWS SNS operations — topics,
publish, subscriptions"; `aws sqs` "AWS SQS operations — list, send, receive, purge"; `aws ecs` "AWS ECS operations
— clusters, services, tasks"; `aws dynamodb` "AWS DynamoDB operations — tables, describe, scan, query"; `aws iam`
"AWS IAM operations — users, roles, policies". RowCommands are `<parent path> <sub>` (e.g. `aws ec2 sg list`).

### `aws configure set`
Source: `plugins/aws/src/aws-command-processor.ts`. Node only: no.
Arguments: `--key` (`-k`, string), `--secret` (`-s`, string), `--region` (`-r`, string), `--profile` (`-p`, string,
default `default`). Permission `aws:write`.
--json: none.
Blocks, in order:
1. `text` success "AWS configuration updated."
2. `actions`: Test the connection -> `aws status`
Errors (style error, exit 1): "Error: Both --key and --secret must be provided together." (only one of them);
"Error: Provide at least one of --key/--secret, --region, or --profile." (none given).
Exit codes: 0 ok, 1 errors above.
Behaviour change: errors gain the `Error: ` prefix; the action is new.

### `aws configure get`
Source: `plugins/aws/src/aws-command-processor.ts`. Node only: no.
Arguments: none.
Blocks, in order:
1. `key-value` (untyped texts): Access Key ID (first 4 + `***` + last 5 characters, `****` when 8 characters or
   fewer, `(not set)`), Secret Access Key (`****` or `(not set)`), Region (or `(not set)`), Profile (or `default`).
Exit codes: 0.
Behaviour change: none (same v1 text).

### `aws configure profiles`
Source: `plugins/aws/src/aws-command-processor.ts`. Node only: no.
Arguments: none. Reads `~/.aws/credentials` (`[name]`) and `~/.aws/config` (`[profile name]` or `[name]`).
Blocks, in order:
1. `table`: columns Profile (`profile`, text); one row per distinct profile, sorted.
Empty: `info` "No AWS profiles found in ~/.aws/credentials or ~/.aws/config.", exit 0.
Exit codes: 0.
Behaviour change: was a `list` block (now a table with the header Profile); the empty text was style warning.

### `aws status`
Source: `plugins/aws/src/aws-command-processor.ts`. Node only: no.
Arguments: none.
Blocks, in order:
1. `progress` "Checking the AWS connection ..." (STS GetCallerIdentity)
2. `text` success "AWS connection successful."
3. `key-value` (texts): Account, Arn, UserId (each `(unknown)` when missing)
Errors (style error, exit 1): "Error: No AWS credentials configured. Run "aws configure set --key <key> --secret
<secret>" or set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY environment variables." (error name
`CredentialsProviderError` or `NoSuchKey`, or message containing `Could not load credentials`); "Error: AWS status
check failed: <message>" (any other error).
Exit codes: 0 ok, 1 errors above.
Behaviour change: progress line; errors gain `Error: `.

### `aws s3 ls`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: optional positional `s3://bucket[/prefix]`; `--region` (`-r`), `--output` (`-o`, default table).
--json: unchanged; prints the `Buckets` array of ListBuckets (no value) or every object of ListObjectsV2 (all pages).
--output text: unchanged; buckets a `list` of `<YYYY-MM-DD>  <name>` (`(unknown)` date); objects text rows
`<YYYY-MM-DD HH:MM:SS>\t<size as "1.5 KB" (formatBytes, one decimal, 1024 base), "0 B" when missing>\t<key>`.
Blocks, in order (no value: buckets):
1. `progress` "Listing buckets ..."
2. `table`: columns Name (`name`, text), Created (`created`, datetime); one row per bucket; rowCommands
   `aws s3 ls s3://<name>`
Blocks, in order (value: objects):
1. `progress` "Listing objects in s3://<bucket>/<prefix> ..." (prefix empty when none)
2. `table`: columns Last Modified (`lastModified`, datetime), Size (`size`, bytes, raw byte count, null when
   missing), Key (`key`, text); one row per object; rowCommands `aws s3 presign s3://<bucket>/<key>`
Empty: `info` "No buckets found." / "No objects found in s3://<bucket>/<prefix>", exit 0.
Errors (style error, exit 1): "Error: Invalid S3 URI: "<value>". Expected format: s3://bucket[/prefix]";
"Error: Failed to list buckets: <message>"; "Error: Failed to list objects: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: buckets were a `list`, now a table; errors gain `Error: `; empty is info.

### `aws s3 cp`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: positional source `s3://bucket/key`; `--dest` (`-d`, string, required), `--region` (`-r`). Permission
`aws:write`. Not destructive: no confirm.
Blocks, in order:
1. `progress` "Copying <source> to <dest> ..." (CopyObject, CopySource `<srcBucket>/<srcKey>`)
2. `text` success "Copied <source> to <dest>"
Errors (style error, exit 1): "Error: Source S3 URI is required. Usage: s3 cp <s3://bucket/key> --dest
<s3://bucket/key>"; "Error: Destination is required. Use --dest <s3://bucket/key>."; "Error: Invalid source S3 URI:
"<source>". Expected format: s3://bucket/key"; "Error: Invalid destination S3 URI: "<dest>". Expected format:
s3://bucket/key"; "Error: Failed to copy object: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws s3 rm`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: positional `s3://bucket/key`; `--dry-run` (boolean), `--region` (`-r`), `--yes` (`-y`, boolean, new).
Permission `aws:write`.
Blocks, in order:
1. (`--dry-run`) `text` warning "[DRY RUN] Would delete <uri>", exit 0, nothing else.
2. `progress` "Deleting <uri> ..." (DeleteObject)
3. `text` success "Deleted <uri>"
Prompts: confirm "Delete <uri>?" (flag `yes`, also `-y`); declined: `info` "Not deleted.", exit 0.
Errors (style error, exit 1): "Error: S3 URI is required. Usage: s3 rm <s3://bucket/key>"; "Error: Invalid S3 URI:
"<value>". Expected format: s3://bucket/key"; "Error: Failed to delete object: <message>"; not interactive
without `--yes`: "This command needs an answer (Delete <uri>?). Run it in an interactive terminal, or pass --yes".
Exit codes: 0 ok (also declined), 1 errors above.
Behaviour change: asks first (scripts and MCP need `--yes`).

### `aws s3 mb`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: positional bucket name; `--region` (`-r`). Permission `aws:write`.
Blocks, in order:
1. `progress` "Creating bucket <name> ..."
2. `text` success "Bucket "<name>" created successfully."
3. `actions`: List -> `aws s3 ls s3://<name>`
Errors (style error, exit 1): "Error: Bucket name is required. Usage: s3 mb <bucket-name>"; "Error: Failed to create
bucket: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws s3 rb`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: positional bucket name; `--dry-run`, `--region` (`-r`), `--yes` (`-y`, new). Permission `aws:write`.
Blocks, in order:
1. (`--dry-run`) `text` warning "[DRY RUN] Would delete bucket "<name>"", exit 0.
2. `progress` "Deleting bucket <name> ..."
3. `text` success "Bucket "<name>" deleted successfully."
Prompts: confirm "Delete bucket <name>?" (flag `yes`, also `-y`); declined: `info` "Not deleted.", exit 0.
Errors (style error, exit 1): "Error: Bucket name is required. Usage: s3 rb <bucket-name>"; "Error: Failed to delete
bucket: <message>"; not interactive without `--yes`: "This command needs an answer (Delete bucket <name>?). Run it
in an interactive terminal, or pass --yes".
Exit codes: 0 ok (also declined), 1 errors above.
Behaviour change: asks first.

### `aws s3 presign`
Source: `plugins/aws/src/processors/s3-processor.ts`. Node only: no.
Arguments: positional `s3://bucket/key`; `--expires` (`-e`, number, default 3600), `--region` (`-r`).
Blocks, in order (signed locally, no AWS call, no progress):
1. `text` (no style) the pre-signed GET URL
2. `text` info "Expires in <n> seconds."
Errors (style error, exit 1): "Error: S3 URI is required. Usage: s3 presign <s3://bucket/key>"; "Error: Invalid S3
URI: "<value>". Expected format: s3://bucket/key"; "Error: --expires must be a positive number of seconds.";
"Error: Failed to generate pre-signed URL: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ec2 list`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; prints every instance of every reservation of DescribeInstances.
--output text: unchanged; rows `<id|(unknown)>\t<Name tag|(none)>\t<state|(unknown)>\t<type|(unknown)>\t<public ip|(none)>`.
Blocks, in order:
1. `progress` "Listing instances ..."
2. `table`: columns Instance ID (`instanceId`, code), Name (`name`, text: the `Name` tag), State (`state`, status,
   tones EC2 instance state), Type (`type`, text), Public IP (`publicIp`, text); one row per instance; rowCommands
   `aws ec2 describe <id>`
Empty: `info` "No instances found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list instances: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ec2 describe`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: positional instance id; `--region` (`-r`).
Blocks, in order:
1. `progress` "Describing instance <id> ..."
2. `heading` "<Name tag, else the instance id>" (no level, icon `server`)
3. `key-value`: Instance ID (text, `(unknown)`), Name (text, `(none)`), State (status, tones EC2 instance state,
   null when missing), Type (text, `(unknown)`), Availability Zone (text, `(unknown)`), Public IP (text, `(none)`),
   Private IP (text, `(none)`), Launch Time (datetime, null when missing), Security Groups (text
   `<GroupId> (<GroupName>)` joined with `, `, `(none)`)
4. `actions` (when the state is `stopped`): Start -> `aws ec2 start <id>`; (when `running`): Stop -> `aws ec2 stop
   <id>` (tone error), Reboot -> `aws ec2 reboot <id>`; omitted otherwise.
Errors (style error, exit 1): "Error: Instance ID is required. Usage: ec2 describe <instance-id>"; "Error: Instance
"<id>" not found."; "Error: Failed to describe instance: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: Launch Time empty instead of `(unknown)` when missing; heading and actions new.

### `aws ec2 start`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: positional instance id; `--region` (`-r`). Permission `aws:write`. Not destructive: no confirm.
Blocks, in order:
1. `progress` "Starting instance <id> ..."
2. `text` success "Starting instance <id>... done"
Errors (style error, exit 1): "Error: Instance ID is required. Usage: ec2 start <instance-id>"; "Error: Failed to
start instance: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ec2 stop`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: positional instance id; `--dry-run`, `--region` (`-r`), `--yes` (`-y`, new). Permission `aws:write`.
Blocks, in order:
1. (`--dry-run`) `text` warning "[DRY RUN] Would stop instance <id>", exit 0.
2. `progress` "Stopping instance <id> ..."
3. `text` success "Stopping instance <id>... done"
Prompts: confirm "Stop instance <id>?" (flag `yes`, also `-y`); declined: `info` "Not stopped.", exit 0.
Errors (style error, exit 1): "Error: Instance ID is required. Usage: ec2 stop <instance-id>"; "Error: Failed to stop
instance: <message>"; not interactive without `--yes`: "This command needs an answer (Stop instance <id>?). Run it
in an interactive terminal, or pass --yes".
Exit codes: 0 ok (also declined), 1 errors above.
Behaviour change: asks first.

### `aws ec2 reboot`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: positional instance id; `--dry-run`, `--region` (`-r`). Permission `aws:write`. Not destructive: no
confirm.
Blocks, in order:
1. (`--dry-run`) `text` warning "[DRY RUN] Would reboot instance <id>", exit 0.
2. `progress` "Rebooting instance <id> ..."
3. `text` success "Rebooting instance <id>... done"
Errors (style error, exit 1): "Error: Instance ID is required. Usage: ec2 reboot <instance-id>"; "Error: Failed to
reboot instance: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ec2 sg list`
Source: `plugins/aws/src/processors/ec2-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `SecurityGroups` array. --output text: unchanged rows `<GroupId>\t<GroupName>\t<VpcId|(none)>\t<Description|(none)>`.
Blocks, in order:
1. `progress` "Listing security groups ..."
2. `table`: columns Group ID (`groupId`, code), Group Name (`groupName`, text), VPC ID (`vpcId`, code), Description
   (`description`, text); one row per group.
Empty: `info` "No security groups found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list security groups: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws lambda list`
Source: `plugins/aws/src/processors/lambda-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `Functions` array. --output text: unchanged rows `<name>\t<runtime>\t<MemorySize in MB>\t<LastModified as returned>`.
Blocks, in order:
1. `progress` "Listing Lambda functions ..."
2. `table`: columns Name (`name`, text), Runtime (`runtime`, text), Memory (`memory`, bytes: MemorySize x 1048576),
   Last Modified (`lastModified`, datetime); one row per function; rowCommands `aws lambda logs <name>`
Empty: `info` "No Lambda functions found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list Lambda functions: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: the column "Memory (MB)" is now "Memory" in bytes (v1 text `128.0 MB`).

### `aws lambda invoke`
Source: `plugins/aws/src/processors/lambda-processor.ts`. Node only: no.
Arguments: positional function name; `--payload` (`-p`, string, sent as UTF-8 bytes), `--region` (`-r`).
Permission `aws:write`. Not destructive: no confirm.
Blocks, in order:
1. `progress` "Invoking <name> ..."
2. `json` `{ StatusCode, ExecutedVersion (or "(unknown)"), Result }` (Result: the payload parsed as JSON, else the
   string; `null` without a payload) — unchanged.
Errors (style error, exit 1): "Error: Function name is required. Usage: lambda invoke <function-name>"; "Error:
Function error (<FunctionError>): <payload text or (no details)>"; "Error: Failed to invoke function: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: the progress line precedes the JSON in the v1 text.

### `aws lambda logs`
Source: `plugins/aws/src/processors/lambda-processor.ts`. Node only: no.
Arguments: positional function name; `--limit` (`-l`, number, default 50), `--region` (`-r`). Log group
`/aws/lambda/<name>` (FilterLogEvents).
Blocks, in order:
1. `progress` "Fetching logs from /aws/lambda/<name> ..."
2. `table`: columns Time (`time`, datetime: the event timestamp), Message (`message`, text, trailing whitespace
   trimmed); one row per event.
Empty: `info` "No log events found for /aws/lambda/<name>.", exit 0.
Errors (style error, exit 1): "Error: Function name is required. Usage: lambda logs <function-name>"; "Error:
--limit must be a positive number."; "Error: Failed to fetch logs: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: was one text of `YYYY-MM-DD HH:MM:SS  message` lines; now a table.

### `aws cloudwatch alarms`
Source: `plugins/aws/src/processors/cloudwatch-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `MetricAlarms` array. --output text: unchanged rows `<name>\t<state>\t<metric>\t<namespace>`.
Blocks, in order:
1. `progress` "Listing alarms ..."
2. `table`: columns Name (`name`, text), State (`state`, status, tones CloudWatch alarm), Metric (`metric`, text),
   Namespace (`namespace`, text); one row per alarm; rowCommands `aws cloudwatch metrics <namespace>`
Empty: `info` "No alarms found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list alarms: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws cloudwatch logs`
Source: `plugins/aws/src/processors/cloudwatch-processor.ts`. Node only: no.
Arguments: positional log group; `--filter` (`-f`, string), `--limit` (`-l`, number, default 50, not validated),
`--region` (`-r`).
Blocks, in order:
1. `progress` "Fetching log events from <group> ..."
2. `table`: columns Time (`time`, datetime), Message (`message`, text, trailing whitespace trimmed); one row per event.
Empty: `info` "No log events found.", exit 0.
Errors (style error, exit 1): "Error: Log group name is required. Usage: cloudwatch logs <log-group>"; "Error: Failed
to fetch log events: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: was one text of `<ISO> message` lines; now a table.

### `aws cloudwatch metrics`
Source: `plugins/aws/src/processors/cloudwatch-processor.ts`. Node only: no.
Arguments: positional namespace; `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `Metrics` array. --output text: unchanged rows `<MetricName>\t<Name=Value, Name=Value>`.
Blocks, in order:
1. `progress` "Listing metrics in <namespace> ..."
2. `table`: columns Metric (`metric`, text), Dimensions (`dimensions`, tags: `Name=Value` per dimension); one row
   per metric.
Empty: `info` "No metrics found for namespace "<namespace>".", exit 0.
Errors (style error, exit 1): "Error: Namespace is required. Usage: cloudwatch metrics <namespace>"; "Error: Failed to
list metrics: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: header MetricName -> Metric.

### `aws sns topics`
Source: `plugins/aws/src/processors/sns-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `Topics` array. --output text: unchanged `list` of the ARNs.
Blocks, in order:
1. `progress` "Listing SNS topics ..."
2. `table`: columns Name (`name`, text: the part after the last `:` of the ARN), Topic ARN (`topicArn`, code); one
   row per topic; rowCommands `aws sns subscriptions <arn>`
Empty: `info` "No SNS topics found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list SNS topics: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: was a `list` of ARNs; now a table.

### `aws sns publish`
Source: `plugins/aws/src/processors/sns-processor.ts`. Node only: no.
Arguments: positional topic ARN; `--message` (`-m`, string, required), `--region` (`-r`). Permission `aws:write`.
Not destructive: no confirm.
Blocks, in order:
1. `progress` "Publishing to <arn> ..."
2. `text` success "Message published successfully. MessageId: <id or (unknown)>"
Errors (style error, exit 1): "Error: Topic ARN is required. Usage: sns publish <topic-arn> --message <message>";
"Error: --message is required. Usage: sns publish <topic-arn> --message <message>"; "Error: Failed to publish
message: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws sns subscriptions`
Source: `plugins/aws/src/processors/sns-processor.ts`. Node only: no.
Arguments: optional positional topic ARN (ListSubscriptionsByTopic, else ListSubscriptions); `--region` (`-r`),
`--output` (`-o`).
--json: unchanged; the `Subscriptions` array. --output text: unchanged rows `<SubscriptionArn>\t<Protocol>\t<Endpoint>\t<TopicArn>`.
Blocks, in order:
1. `progress` "Listing SNS subscriptions ..."
2. `table`: columns Subscription ARN (`subscriptionArn`, code), Protocol (`protocol`, text), Endpoint (`endpoint`,
   text), Topic ARN (`topicArn`, code); one row per subscription.
Empty: `info` "No SNS subscriptions found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list SNS subscriptions: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws sqs list`
Source: `plugins/aws/src/processors/sqs-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`, now described `table|json|text`, default `table`; was `list`).
--json: unchanged; the `QueueUrls` array. --output text: unchanged `list` of the URLs.
Blocks, in order:
1. `progress` "Listing SQS queues ..."
2. `table`: columns Name (`name`, text: the last path segment of the URL), URL (`url`, code); one row per queue.
Empty: `info` "No SQS queues found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list SQS queues: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: was a `list`; now a table.

### `aws sqs send`
Source: `plugins/aws/src/processors/sqs-processor.ts`. Node only: no.
Arguments: positional queue URL; `--message` (`-m`, string, required), `--region` (`-r`). Permission `aws:write`.
Not destructive: no confirm.
Blocks, in order:
1. `progress` "Sending the message ..."
2. `text` success "Message sent successfully. MessageId: <id>"
Errors (style error, exit 1): "Error: Queue URL is required. Usage: sqs send <queue-url> --message <body>"; "Error:
--message is required. Usage: sqs send <queue-url> --message <body>"; "Error: Failed to send message: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws sqs receive`
Source: `plugins/aws/src/processors/sqs-processor.ts`. Node only: no.
Arguments: positional queue URL; `--max` (`-n`, number, default 1), `--region` (`-r`), `--output` (`-o`, new:
`table|json`, `text` also works).
--json (`--output json`, new flag): the `Messages` array as one `json` block — exactly the old default output.
--output text: rows `<MessageId>\t<Body>`.
Blocks, in order:
1. `progress` "Receiving messages ..."
2. `table`: columns Message ID (`messageId`, code), Body (`body`, text); one row per message.
Empty: `info` "No messages available in the queue.", exit 0.
Errors (style error, exit 1): "Error: Queue URL is required. Usage: sqs receive <queue-url>"; "Error: Failed to
receive messages: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: default output was the JSON of the messages; now a table (the JSON with `--output json`).
Not destructive: no confirm.

### `aws sqs purge`
Source: `plugins/aws/src/processors/sqs-processor.ts`. Node only: no.
Arguments: positional queue URL; `--dry-run`, `--region` (`-r`), `--yes` (`-y`, new). Permission `aws:write`.
Blocks, in order:
1. (`--dry-run`) `text` warning "[dry-run] Would purge all messages from queue: <url>", exit 0.
2. `progress` "Purging <url> ..."
3. `text` success "Queue purged successfully: <url>"
Prompts: confirm "Purge all messages from <url>?" (flag `yes`, also `-y`); declined: `info` "Not purged.", exit 0.
Errors (style error, exit 1): "Error: Queue URL is required. Usage: sqs purge <queue-url>"; "Error: Failed to purge
queue: <message>"; not interactive without `--yes`: "This command needs an answer (Purge all messages from <url>?).
Run it in an interactive terminal, or pass --yes".
Exit codes: 0 ok (also declined), 1 errors above.
Behaviour change: asks first.

### `aws ecs clusters`
Source: `plugins/aws/src/processors/ecs-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `clusters` of DescribeClusters. --output text: unchanged rows `<name>\t<status>\t<running>\t<pending>`.
Blocks, in order:
1. `progress` "Listing ECS clusters ..." (one progress around ListClusters + DescribeClusters; DescribeClusters is
   skipped when there are no ARNs)
2. `table`: columns Cluster Name (`clusterName`, text), Status (`status`, status, tones ECS cluster), Running Tasks
   (`runningTasks`, number, 0 when missing), Pending Tasks (`pendingTasks`, number, 0 when missing); rowCommands
   `aws ecs services <name>`
Empty: `info` "No ECS clusters found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list ECS clusters: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ecs services`
Source: `plugins/aws/src/processors/ecs-processor.ts`. Node only: no.
Arguments: positional cluster; `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `services` of DescribeServices. --output text: unchanged rows `<name>\t<status>\t<desired>\t<running>\t<pending>`.
Blocks, in order:
1. `progress` "Listing ECS services in <cluster> ..."
2. `table`: columns Service Name (`serviceName`, text), Status (`status`, status, tones ECS service), Desired
   (`desired`, number), Running (`running`, number), Pending (`pending`, number) (0 when missing)
3. `actions`: Tasks -> `aws ecs tasks <cluster>` (default format only)
Empty: `info` "No ECS services found in cluster "<cluster>".", exit 0.
Errors (style error, exit 1): "Error: Cluster name or ARN is required. Usage: ecs services <cluster>"; "Error: Failed
to list ECS services: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws ecs tasks`
Source: `plugins/aws/src/processors/ecs-processor.ts`. Node only: no.
Arguments: positional cluster; `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `tasks` of DescribeTasks. --output text: unchanged rows `<task id>\t<lastStatus>\t<definition>\t<YYYY-MM-DD HH:MM:SS|(not started)>`.
Blocks, in order:
1. `progress` "Listing ECS tasks in <cluster> ..."
2. `table`: columns Task ID (`taskId`, code: last `/` segment of the task ARN), Status (`status`, status, tones ECS
   task), Definition (`definition`, text: last `/` segment of the definition ARN), Started (`started`, datetime,
   null when not started)
Empty: `info` "No ECS tasks found in cluster "<cluster>".", exit 0.
Errors (style error, exit 1): "Error: Cluster name or ARN is required. Usage: ecs tasks <cluster>"; "Error: Failed to
list ECS tasks: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws dynamodb tables`
Source: `plugins/aws/src/processors/dynamodb-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`, now described `table|json|text`, default `table`; was `list`).
--json: unchanged; the `TableNames` array. --output text: unchanged `list` of the names.
Blocks, in order:
1. `progress` "Listing DynamoDB tables ..."
2. `table`: columns Table (`table`, text); one row per table; rowCommands `aws dynamodb describe <table>`
Empty: `info` "No DynamoDB tables found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list DynamoDB tables: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: was a `list`; now a table.

### `aws dynamodb describe`
Source: `plugins/aws/src/processors/dynamodb-processor.ts`. Node only: no.
Arguments: positional table; `--region` (`-r`).
Blocks, in order:
1. `progress` "Describing table <table> ..."
2. `heading` "<TableName>" (no level, icon `db`)
3. `key-value`: TableName (text, `(unknown)`), TableStatus (status, tones DynamoDB table, null when missing),
   ItemCount (number, 0 when missing), TableSizeBytes (bytes, 0 when missing), KeySchema (text
   `<attr> (<HASH|RANGE>)` joined with `, `), CreationDateTime (datetime, null when missing)
4. `actions`: Scan -> `aws dynamodb scan <table>`
Errors (style error, exit 1): "Error: Table name is required. Usage: dynamodb describe <table-name>"; "Error: Table
"<table>" not found." (no `Table` in the answer); "Error: Failed to describe DynamoDB table: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: TableSizeBytes reads `2.0 KB` instead of `2048` in the v1 text.

### `aws dynamodb scan`
Source: `plugins/aws/src/processors/dynamodb-processor.ts`. Node only: no.
Arguments: positional table; `--limit` (`-l`, number, default 25), `--region` (`-r`).
Blocks, in order:
1. `progress` "Scanning <table> ..."
2. `json` the `Items` array (DynamoDB JSON, `[]` when none) — unchanged.
Errors (style error, exit 1): "Error: Table name is required. Usage: dynamodb scan <table-name>"; "Error: Failed to
scan DynamoDB table: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws dynamodb query`
Source: `plugins/aws/src/processors/dynamodb-processor.ts`. Node only: no.
Arguments: positional table; `--key` (`-k`, string, required: KeyConditionExpression), `--filter` (`-f`,
FilterExpression), `--region` (`-r`).
Blocks, in order:
1. `progress` "Querying <table> ..."
2. `json` the `Items` array — unchanged.
Errors (style error, exit 1): "Error: Table name is required. Usage: dynamodb query <table-name> --key <expression>";
"Error: --key (KeyConditionExpression) is required. Usage: dynamodb query <table-name> --key <expression>"; "Error:
Failed to query DynamoDB table: <message>".
Exit codes: 0 ok, 1 errors above.

### `aws iam users`
Source: `plugins/aws/src/processors/iam-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `Users` array. --output text: unchanged rows `<UserName>\t<UserId>\t<Arn>\t<YYYY-MM-DD>`.
Blocks, in order:
1. `progress` "Listing IAM users ..."
2. `table`: columns User Name (`userName`, text), User ID (`userId`, code), ARN (`arn`, code), Created (`created`,
   datetime); one row per user.
Empty: `info` "No IAM users found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list IAM users: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: headers UserName/UserId/Arn/CreateDate -> User Name/User ID/ARN/Created; full ISO date.

### `aws iam roles`
Source: `plugins/aws/src/processors/iam-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`).
--json: unchanged; the `Roles` array. --output text: unchanged rows `<RoleName>\t<RoleId>\t<Arn>\t<YYYY-MM-DD>`.
Blocks, in order:
1. `progress` "Listing IAM roles ..."
2. `table`: columns Role Name (`roleName`, text), Role ID (`roleId`, code), ARN (`arn`, code), Created (`created`,
   datetime); one row per role.
Empty: `info` "No IAM roles found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list IAM roles: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: headers RoleName/RoleId/Arn/CreateDate -> Role Name/Role ID/ARN/Created.

### `aws iam policies`
Source: `plugins/aws/src/processors/iam-processor.ts`. Node only: no.
Arguments: `--region` (`-r`), `--output` (`-o`). Customer-managed policies only (`Scope: Local`).
--json: unchanged; the `Policies` array. --output text: unchanged rows `<PolicyName>\t<Arn>\t<AttachmentCount>`.
Blocks, in order:
1. `progress` "Listing IAM policies ..."
2. `table`: columns Policy Name (`policyName`, text), ARN (`arn`, code), Attachments (`attachments`, number, 0 when
   missing); one row per policy.
Empty: `info` "No IAM policies found.", exit 0.
Errors (style error, exit 1): "Error: Failed to list IAM policies: <message>".
Exit codes: 0 ok, 1 errors above.
Behaviour change: headers PolicyName/Arn/AttachmentCount -> Policy Name/ARN/Attachments.

## Documentation, portal, public API

All of these exist in the Node, Python and .NET servers (docs, portal and public-api plugins). Tables carry
`headers` (the column titles) next to `columns`, as the framework writes them; a key-value entry without a type is
`{ key, value }` only. Every `--json` output is one `text` block without a style holding `JSON.stringify(x, null, 2)`
of the same object as before (byte for byte), exit 0, for v1 and v2 clients alike.

### `docs` (= `docs list`), `docs list` (alias `ls`)
Source: `plugins/docs/docs-command.ts`. Node only: no (Python `plugins/docs/qodalis_cli_docs/docs_command.py`, .NET `plugins/docs/CliDocsCommandProcessor.cs`).
Arguments: flags `--group` (string, no alias, no default: only the pages of this group, compared ignoring case), `--json` (boolean).
--json: unchanged; prints the page list `[{ slug, title, group, order }]` (after the `--group` filter), `[]` when empty.
Blocks, in order:
1. `table`: columns Group (`group`, text), Slug (`slug`, code), Title (`title`, text); one row per page, the groups in the order each group first appears in the page order and, inside a group, the pages in page order (a group whose pages are not adjacent is still listed once, all its rows together); rowCommands `docs read <slug>`.
Empty: `info` "No documentation pages." (no pages) or "No documentation pages in the group <group>." (`--group` given, `<group>` as typed), exit 0.
Prompts: none.
Errors (style error, exit 1): "Error: --group needs a group name" (`--group` without a value or blank).
Exit codes: 0 ok, 1 errors above.
v1 plain text: `Group | Slug | Title` then `Guides | intro | Welcome to RateBell API` ... one line per row.
Behaviour change: the grouped text (`Guides` / `  intro   Welcome ...` / blank line between groups) is now one table with a Group column; the `--group` error exits 1 (was 0, plain text).

### `docs read` (aliases `show`, `cat`)
Source: `plugins/docs/docs-command.ts`. Node only: no (Python, .NET as above).
Arguments: one positional `<slug>`; flag `--json` (boolean).
--json: unchanged; prints the page view `{ slug, title, group, order, markdown }` (variables replaced).
Blocks, in order:
1. `code`, language `markdown`, no title: the page's markdown with the variables replaced and trimmed; when it does not start with `#`, `# <title>` is put first, followed by `\n\n<markdown>` when the markdown is not empty (exactly the former text).
Prompts: none.
Errors (style error, exit 1):
- "Error: name the page: docs read <slug> (docs list shows them)" (no slug)
- "Error: one page at a time: docs read <slug>" (more than one positional)
- "Error: page not found: <slug> (docs list shows the pages)" (unknown slug)
Exit codes: 0 ok, 1 errors above.
v1 plain text: identical to before (a `code` block without a title downgrades to its text).
Behaviour change: errors exit 1 with the error style (were exit 0 plain text).

### `portal` (= `portal status`), `portal status`
Source: `plugins/portal/portal-command.ts`. Node only: no (Python `plugins/portal/qodalis_cli_portal/portal_command.py`, .NET `plugins/portal/CliPortalCommandProcessor.cs`). Needs `config:read`.
Arguments: flag `--json` (boolean).
--json: unchanged; prints the status `{ name, logo, theme, footerLinks, docs (with pageCount), api, site }`.
Blocks, in order (the site is "found" when `site.found` is true and `site.source` is set):
1. `key-value`: Portal (text, the mount path, e.g. `/qcli/portal`), Site (status, value `found` or `not found`, tones {found: success, not found: error}); when found also Source (text: the source's label, one of `setSiteDir`, `@qodalis/cli-server-portal`, `qodalis-console/portal/dist (or cli-server-dashboard/portal/dist)`, `bundled with the plugin`) and Directory (text, the site directory).
2. `callout` warning, no title, text "The portal is not served: install @qodalis/cli-server-portal or call setSiteDir." (only when not found)
3. `heading` "Sections" (level 2, no icon)
4. `table`: columns Section (`section`, code), Title (`title`, text), Pages (`pages`, number), URL (`url`, code); rows: `['docs', <docs title>, <page count or null>, <docs pages URL e.g. /qcli/docs/pages>]` when the docs section exists, then `['api', <api title>, null, <OpenAPI URL e.g. /qcli/api/openapi.json>]` when the API section exists; no rowCommands. Without both sections instead: `info` "No sections: the site shows \"Nothing published yet\"." (the inner quotes are plain double quotes).
5. `heading` "Branding" (level 2, no icon)
6. `key-value` (all text): name (the portal name), logoUrl (`(none)` without a logo; a `data:` URL as its header up to and including the first comma, then `… (<length> characters)`, e.g. `data:image/png;base64,… (34 characters)`; else the URL), themeMode (`system` | `light` | `dark`), footerLinks (`<label> (<url>)` joined with `, `, or `(none)`).
7. `callout` info, no title, text "Change the branding with config set portal.branding.<key> <value> (name, logoUrl, themeMode, footerLinks)."
8. `actions`: Branding -> `config get portal.branding` (always)
Prompts: none.
Errors: none (exit 0).
Exit codes: 0.
v1 plain text: `Portal: /qcli/portal`, `Site: found`, `Source: setSiteDir`, `Directory: <dir>`, `Sections`, `Section | Title | Pages | URL`, `docs | Guides | 3 | /qcli/docs/pages`, `api | API reference |  | /qcli/api/openapi.json`, `Branding`, `name: ...`, `logoUrl: ...`, `themeMode: ...`, `footerLinks: ...`, the hint, `Branding: config get portal.branding`.
Behaviour change: the text layout (key-value lines instead of `Site: found, <source> (<dir>)`, a table for the sections, `name: X` instead of `  name         X`). `formatPortalStatus(status)` is still exported (package index) and still returns the former text; the command no longer uses it.

### `api` (= `api usage`), `api usage`
Source: `plugins/public-api/api-command.ts`. Node only: no (Python `plugins/public-api/qodalis_cli_public_api/api_command.py`, .NET `plugins/public-api/Commands/CliApiCommandProcessor.cs`).
Arguments: flags `--user` (string: another account by name or id; needs `tokens:read` unless it is yourself), `--days` (number, default 7, a whole number 1-30, today included), `--json` (boolean).
--json: unchanged; prints `{ user: { id, name }, days, today, quota, tokens }` (each token's `usage.days` cut to the last `days`).
Blocks, in order:
1. `key-value`: User (text, the account's name), Requests today (number, every token's requests today, revoked ones too), Quota (text, `formatQuota`: `<n> per day`, `<n> per minute` joined with `, `; `unlimited`; `no API access` when a limit is 0 or below).
2. Without tokens: `info` "<name> has no API tokens.", exit 0 (nothing after).
3. `table`: columns Day (`day`, text, `YYYY-MM-DD` UTC), then one column per token in the account's token order: title = the token's name, key `token1`, `token2`, ... (by position, so equal names do not clash), type number; then Total (`total`, number). One row per day of the last `days` days, oldest first: `[date, <requests per token, 0 when none>..., <sum of the row>]`; then a last row `['Total', <each token's sum over the days>..., <sum of those>]`. No rowCommands.
Prompts: none.
Errors (style error, exit 1), checked in this order:
- "Error: --days must be a whole number from 1 to 30" (`--days` without a value, not an integer, below 1 or above 30)
- "Error: --user needs a name or id" (`--user` without a value or blank)
- "Error: no signed-in user: name the account with --user <name|id>" (no caller and no `--user`)
- "Error: user not found: <name|id>" (trimmed as given)
- "Error: another account's usage needs tokens:read"
- "Error: <message>" (the usage service's PublicApiError)
Exit codes: 0 ok, 1 errors above.
v1 plain text: `User: alice`, `Requests today: 13`, `Quota: 1000 per day, 60 per minute`, `Day | website | ci-bot | Total`, `2026-11-23 | 0 | 0 | 0`, ..., `Total | 5 | 10 | 15`.
Behaviour change: `alice: 13 request(s) today (every token, revoked ones too)` / `Quota: ...` become a key-value; the aligned columns become a table (the Total row is kept as the last row); errors exit 1 with the error style. `formatAccountUsage` and `formatQuota` are still exported; `formatAccountUsage` still returns the former text, the command no longer uses it.

## weather plugin

Exists in all three servers (Python `plugins/weather/qodalis_cli_weather/weather_module.py`, .NET `plugins/weather/CliWeatherCommandProcessor.cs`). Data from Open-Meteo (header `User-Agent: qodalis-cli/1.0`): the geocoder `https://geocoding-api.open-meteo.com/v1/search?name=<name>&count=10&language=en&format=json` (the place split at its first comma into a name and a qualifier; a `<lat>,<lon>` place is not geocoded), then `https://api.open-meteo.com/v1/forecast?...` (design `web-cli/docs/superpowers/specs/2026-12-07-console-overview-plugin-settings-weather-design.md`, section 1). A non-2xx answer is the error `HTTP <status>: <statusText>`; a place the geocoder does not know is the error `place not found: <place>`; an answer without `current` or `daily.time` is `unexpected answer from Open-Meteo`. Numbers are rounded half away from zero to whole numbers (visibility to one decimal); a value that is not a finite number is `null`. The expected output of every scenario against the shared fixtures (`plugins/weather/fixtures`) is in `plugins/weather/fixtures/expected/commands.v2.jsonl` and `commands.v1.jsonl` (regenerate with `npm run generate:weather-expected`); the Python and .NET servers must produce those lines byte for byte, and the REST answers (`expected/rest/*.json`) as parsed JSON. Attribution: Weather data by Open-Meteo.com (CC BY 4.0).

### `weather`, `weather current`
Source: `plugins/weather/weather-module.ts`. Node only: no.
Arguments: positional location text (all positionals), or flag `--location` (string, alias `-l`, default `London`; the module option `defaultLocation` overrides the default); `--location` wins over the positional.
--json: none (no flag).
Blocks, in order:
1. `progress` id `progress-1`, label "Fetching the weather for <location>" (sent at once without `done`; then the same id with `done: true`, or `done: true, tone: error` on failure). `/execute` returns only the final version.
2. `heading` "Weather for <name>, <country>" (level 2, no icon; the geocoding result's `name` and `country`, `<name>` alone without a country, the text as asked for coordinates)
3. `key-value` (from `current`): Condition (text, WMO `weather_code` as text), Temperature (°C) (number, `temperature_2m`), Feels like (°C) (number, `apparent_temperature`), Humidity (%) (number, `relative_humidity_2m`), Wind (km/h) (number, `wind_speed_10m`), Wind direction (text, `wind_direction_10m` as a 16-point compass name), Visibility (km) (number, `visibility` / 1000, one decimal), Pressure (hPa) (number, `pressure_msl`).
Prompts: none.
Errors (style error, exit 1): "Error: failed to fetch weather data: <message>" (fetch failed, non-2xx, place not found, or the answer lacks the fields read above); the progress ends with `tone: error` first.
Exit codes: 0 ok, 1 error above.
v1 plain text: `Fetching the weather for Paris` (the finished progress label), `Weather for Paris, France`, `Condition: Partly cloudy`, `Temperature (°C): 12`, `Feels like (°C): 10`, `Humidity (%): 81`, `Wind (km/h): 15`, `Wind direction: WSW`, `Visibility (km): 10`, `Pressure (hPa): 1015`.
Behaviour change: the text layout (`Temperature: 12°C (feels like 10°C)` is now two typed entries, units in the keys); a failed fetch was `Failed to fetch weather data: <message>` with exit 0, now `Error: failed to fetch weather data: <message>` with exit 1.

### `weather forecast` (alias `fc`)
Source: `plugins/weather/weather-module.ts`. Node only: no.
Arguments: as `weather current`.
--json: none.
Blocks, in order:
1. `progress` id `progress-1`, label "Fetching the forecast for <location>" (as above).
2. `heading` "3-day forecast for <name>, <country>" (level 2, no icon)
3. `table`: columns Date (`date`, text, `daily.time[i]`, `YYYY-MM-DD`), Condition (`condition`, text, WMO `weather_code[i]` as text), Min (°C) (`min`, number, `temperature_2m_min[i]`), Max (°C) (`max`, number, `temperature_2m_max[i]`), Rain (%) (`rain`, number, `precipitation_probability_max[i]`); one row per entry of `daily.time` (3); no rowCommands.
Prompts: none.
Errors (style error, exit 1): "Error: failed to fetch forecast data: <message>"; the progress ends with `tone: error` first.
Exit codes: 0 ok, 1 error above.
v1 plain text: `Fetching the forecast for Paris`, `3-day forecast for Paris, France`, `Date | Condition | Min (°C) | Max (°C) | Rain (%)`, `2026-12-03 | Sunny | 4 | 9 | 0`, ...
Behaviour change: the lines `  2026-12-03: Sunny, 4°C - 9°C, rain 0%` become a table; the failure text gains `Error: `, a lowercase `failed`, and exit 1 (was `Failed to fetch forecast data: ...`, exit 0).

## docker plugin

New in this pass in all three servers (the Node implementation is the reference; design
`web-cli/docs/superpowers/specs/2026-12-04-docker-plugin-design.md`, sections 5 and 6). Source: `plugins/docker/commands.ts`;
the service the commands, routes, MCP tools and the exec socket share: `plugins/docker/service.ts`. The expected output of
every command against the shared fixtures (`plugins/docker/fixtures`) is in `plugins/docker/fixtures/expected/commands.v2.jsonl`
and `commands.v1.jsonl` (one scenario per line: `{ command, exitCode, outputs }`; regenerate with
`npm run generate:docker-expected`): the Python and .NET servers must produce those lines byte for byte.

### Conventions of this section

- Root `docker` needs `docker:read`; a sub-command adds its permission (read: none more; `start|stop|restart|kill|pause|unpause|pull|stacks start|stop|restart|up|pull`
  `docker:manage`; `exec` `docker:exec`; `run`, `create`, `update`, `rm`, `rmi`, `images prune`, `stacks down`, `volumes create|rm|prune`, `networks create|connect|disconnect|rm|prune`, `registries`, `login`, `logout` `docker:admin`).
- Every command takes `--host <name>` (default `local`; an unknown name is `Error: unknown Docker host: <name>`). Where it prints data it takes
  `--json`: one `text` block (no style) holding `JSON.stringify(<the REST route's answer>, null, 2)`, exit 0, for v1 and v2 clients.
- Positionals after the sub-command are the objects (`docker stop web db`); a missing one is the error `Error: name a container: docker <cmd> <container...>`
  (`name an image`, `name a stack`, `name a volume`, `name a network`), exit 1.
- Errors: one `text` block, style `error`, value `Error: <message>` (the message of the REST error: `no such container: x`, `more than one container matches x`,
  `container <name> is protected`, `the Docker plugin is read-only`, `cannot reach Docker at <host>: <message>`, the engine's own text), exit 1. A command over several
  objects writes one line per object, `Error: <object>: <message>` for a failed one, and ends with exit 1 when any failed (the others still run).
- Confirms: a `confirm` prompt with flag `yes` (`--yes`, `-y`). A request that cannot answer ends with ONE error text
  `This command needs an answer (<question>). Run it in an interactive terminal, or pass --yes` (no `Error: ` prefix), exit 1, nothing changed. Declined: info
  line, exit 0 (texts per command). Read-only mode is refused (`Error: the Docker plugin is read-only`) before asking.
- Sign-in: unless the setting `allowUnprotected` is on, every command of a call without a signed-in caller (a server that is not protected) ends with
  `Error: the Docker plugin needs a protected server (sign-in); see its allowUnprotected setting`, exit 1, before anything is asked or sent to the engine.
- A session that cannot be opened (the request did not send `sessions: true`) is the one text of the framework without `Error: ` prefix, as the prompt one.
- Tones: container state `{ running: success, paused: warning, restarting: warning, removing: warning, created: muted, exited: muted, dead: error }`, health
  `{ healthy: success, unhealthy: error, starting: warning }`, stack state `{ running: success, partial: warning, stopped: muted }`, host state
  `{ reachable: success, unreachable: error }`.
- Sizes are `bytes` columns, times `datetime` (ISO 8601 UTC, whole seconds), counts `number`. The ports text of a container is `<public>-><private>/<type>` (or
  `<private>/<type>`) joined by `, `, the IPv4 and IPv6 binding of a port shown once.
- Streaming commands (`logs --follow`, `stats --watch`, `system events --follow`) need a streaming terminal (`command.interactive`); elsewhere the error is
  `Error: --follow needs a streaming terminal` (`--watch` likewise), after the first output where one was written.
- Changes write an audit entry (see the plugin README); the audit `username` and `actor` are the signed-in user, `anonymous` without sign-in.

### `docker`
Arguments: none. Blocks: 1. `heading` "Docker" (level 1, icon `server`); 2. the table of `docker hosts`; 3. when the default host answers, `key-value` Engine (version),
Containers (`<running> running of <total>`), Images (number), Mode (`read-write` or `read only`); 4. `heading` "Commands" (level 1, icon `server`); 5. `table`
Command (code), Description of every sub-command in the order of the code, `rowCommands` `docker <name>` (null for those that need a value).
Without any host: a `text` warning `No Docker host is configured: set endpoint in the docker settings.` instead of 2 and 3.

### `docker hosts`
`--json`: `{ hosts, readOnly }`. Blocks: `table` Name, Endpoint, State (status, host tones: `reachable` / `unreachable`), Version, Containers (number, null when unreachable); then one `text`
warning line `<name>: <error>` per unreachable host (the 502 text).

### `docker ps` (alias `ls`)
Arguments: `--all` (`-a`), `--stack <name>`, `--json` (the route's answer with `all`: the route's `all` is false unless `--all`). Table: Name, Image, State (status), Status, Health (status; empty
when none), Ports (text), Stack; `rowCommands` `docker inspect <name>`. Empty: info "No containers."

### `docker inspect <container>`
Blocks (panels, in this order): `Container` (key-value: Name, ID (12 characters), Image, State (status, tones), Status, Health (status), Created, Started, Finished (datetime), Exit code (number), Restart policy,
Restarts (number), Command (the words joined by spaces), Stack, Service, Platform, Protected (bool)); `Ports` (table IP, Public (number), Private (number), Type, or info "No ports."); `Mounts` (table Type, Source,
Destination, Writable (bool), or "No mounts."); `Networks` (table Name, IP, Gateway, MAC, or "No networks."); `Environment` (key-value, one entry per variable `NAME` -> value, secret-looking values `••••••`, or "No environment.").

### `docker logs <container>`
Arguments: `--tail <n>` (1-2000, default 100; `Error: --tail must be a whole number from 1 to 2000`), `--since <30s|10m|2h|1d|ISO>` (`Error: --since must be a duration (30s, 10m, 2h, 1d) or an ISO 8601 time`;
a duration counts back from now), `--timestamps` (`-t`), `--follow` (`-f`), `--json`. Blocks: the lines oldest first, consecutive lines of one stream as ONE `text` block (lines joined by `\n`); the stderr blocks have style
`warning`; with `--timestamps` each line is `<time> <text>` (the engine's time, with its fraction). Empty: info "No log lines." `--follow` writes the tail, then one block per batch of new lines, until aborted (exit 0).

### `docker stats [container]`
Arguments: container names (default every running container), `--watch` (`-w`), `--json`. Table: Name, CPU (%) (key `cpu`, number), Memory (bytes), Limit (bytes), Memory (%) (key `memoryPercent`, number), Net in, Net out, Block read,
Block write (bytes), PIDs (number). Empty: info "No running containers." `--watch` sends the table with id `docker-stats` and again every 2 s (a later table with the same id replaces it) until aborted.

### `docker start|stop|restart|kill|pause|unpause <container...>`
One block per container: `text` style `success` `<name>: <started|stopped|restarted|killed|paused|unpaused>`, or style `error` `Error: <reference as typed>: <message>`; exit 1 when any failed. An action that is already true
is a success.

### `docker rm <container...>`
Arguments: `--force`, `--volumes` (`-v`), `--yes` (`-y`). Confirm "Remove container <a, b>?" / "Remove containers <a, b>?"; declined: info "Not removed." Then one line per container as above with `<name>: removed`.

### `docker run [options] <image> [command...]`, `docker create [options] <image> [command...]`
Needs `docker:admin`. The words come from the raw command line (the parsed args are not used): options (the Docker CLI's, see the README of the plugin) are read before the image, everything after the image is the command, flags included (`docker run --rm alpine:3.20 echo --host x` runs `echo --host x`); `--host` may also stand before the verb. `run` starts the container, `create` leaves it created; `-d` is accepted. Starts a `container-create` operation: a `progress` block `Creating <name or image>` (while running `...: <step>`, with the bytes of a pull), final label `Created <name or image>` (done) or `Could not create <name or image>` (tone `error`); then, on success, a `text` block style `success` `Created <name> (<shortId>), <state>`. On failure `Error: <error>` and exit 1; when the container exists (a failed start leaves it) a `text` block style `info` `The container <name> (<shortId>) exists, <state>.` follows. Errors before the operation starts are the REST ones, each `Error: <message>` (`name an image: docker run [options] <image> [command...]`, `unknown option --x`, `--env-file is not supported`, `invalid size x ...`, `memory must be at least 6 MB`, `bind mounts are not allowed (see the bindMounts setting)`, `privileged needs the allowPrivileged setting`, `a container named x already exists`, `container x would be hidden or protected`, `the Docker plugin is read-only`).

### `docker update [options] <container>`
Needs `docker:admin`. Options `--restart <policy>[:<n>]`, `--memory`, `--memory-reservation`, `--memory-swap`, `--cpus`, `--cpu-shares`, `--cpuset-cpus`, `--pids-limit` (anywhere on the line); any other option is `Error: unknown option <option>`. The container's spec is read, the options applied and an in-place `container-update` run (a change that would recreate the container, such as removing a limit, is `Error: the change cannot be applied in place ...`). Blocks: a `progress` block `Updating <container>` (final `Updated <container>`, or `Could not update <container>`), then a `text` block style `success` `Updated <name> (<shortId>), <state>`. Without options `Error: nothing to update: give at least one option (--restart, --memory, --cpus, ...)`; without or with more than one container `Error: name a container: docker update [options] <container>` / `Error: docker update takes one container`.

### `docker exec [options] <container> [command...]`
Syntax, as in the docker CLI: the options (`-i`, `-t`, `-it`, `--interactive`, `--tty`, `--user`/`-u`, `--workdir`/`-w`, `--timeout`, `--host`, also `--name=value`) are recognised only BEFORE the container; everything after the container word is the command, taken from the raw command line (not from the parsed args, whose parser would take `-a` of `uname -a` or `-c` of `sh -c` for options) and split like a shell line, quotes respected, words that start with `-` included (`docker exec web uname -a`, `docker exec web sh -c "echo a; exit 3"`, `docker exec web echo --host x` runs `echo --host x`). Without a raw line the parsed positionals are used. The container is the first word that is not a known option. A `--host` given before `exec` (`docker --host prod exec web ls`) is used when none is given between `exec` and the container. The socket's `ready` message labels the session `sh` for the default shell, else the first word of the command.
Arguments: `--user` (`-u`), `--workdir` (`-w`), `--timeout <s>` (1-300, default 30; `Error: --timeout must be a whole number from 1 to 300`). The command is the words after the container; ONE word containing white space is split like a shell
line (`docker exec web "ls -la"`). Blocks: the standard output as a `text` block (one trailing newline removed) when not empty, the standard error as a `text` block with style `warning` when not empty, a `text` warning
"The output was cut at 1 MB." when a stream was cut. Exit code: the command's own. No command: `Error: usage: docker exec <container> <command...>`. A timeout: `Error: the command did not finish in <n> s`, exit 1.
Interactive: `--interactive` (`-i`), `--tty` (`-t`), `--it`, or no command. After the same checks as a run (read-only, host, container, protected, running; the errors are those of a run, e.g. `Error: container worker is not running`) the output is ONE `session` block: `path` `/ws/v1/qcli/docker/exec`, `params` `{ host, container (the name), cmd? (the words, shell-quoted), user? }`, `title` the container name; exit 0. A request that did not send `sessions: true` ends with the text `This command opens an interactive session (<title>). Run it in a web CLI terminal, version 2.12 or newer` (style `error`, no `Error: ` prefix), exit 1; a v1 client sees `Interactive session: <title>`. `-it` may swallow the container as its value: the words are read again from the raw command line.

### `docker images`, `docker images prune`
`images`: `--json`; table Image (the tags joined by `, `, `<none>` when dangling), ID (code, 12 characters), Size (bytes), Created (datetime), Used by (number). Empty: info "No images."
`images prune`: `--all` (`-a`), `--yes`; confirm "Remove dangling images?" / "Remove every unused image?"; declined: info "Nothing removed."; a `text` success `Removed <n> item(s), reclaimed <size>` (size as `1.5 KB`, `296 MB`: one decimal below 10, none above).

### `docker pull <image>`
Blocks: `progress` id `progress-1`, label `Pulling <image with a tag>` (while running the label is `Pulling <ref>: <done> / <total>` in the units above), final label `Pulled <ref>` (done). A failure: the progress ends
with tone `error` and label `Could not pull <ref>`, then a `text` error `Error: <engine message>`, exit 1. A `/execute` answer holds only the final blocks.

### `docker rmi <image...>`
Arguments: `--force`, `--yes`. Confirm "Remove image <a>?" / "Remove images <a, b>?"; declined: info "Not removed."; one line per image `<ref>: removed` or `Error: <ref>: <message>`.

### `docker stacks` (aliases `stack`, `compose`)
`--json`. A folder under a `composeRoots` root with a compose file and no containers is listed with the state `down` (status tone `muted`). Table Name, State (status, stack tones), Containers (number), Services (the names joined by `, `); `rowCommands` `docker stacks show <name>`. Empty: info "No stacks."

### `docker stacks show <name>`
`--json`. Blocks: `heading` `Stack <name> (<state>)` (level 1, icon `server`); the table of `docker ps` without the Stack column (`rowCommands` `docker inspect <name>`); `code` block (language `yaml`, title the file's path) with the first compose
file found by the rule (the label under a root on a unix socket host, else `<root>/<name>/compose.yaml`...) when the server can read it (at most 256 KB); works for a `down` stack (no table rows).

### `docker stacks start|stop|restart <name>`
One line per container, in name order: success `<name>: <started|stopped|restarted>`, or error `Error: <name>: <message>` (a protected container: `container <name> is protected`); exit 1 when any failed.

### `docker stacks pull <name>`
As `docker pull`: progress `Pulling the images of <name>` (while running `...: <image> (<i>/<n>)`), final `Pulled the images of <name>`, failure `Could not pull the images of <name>` plus the error.

### `docker stacks up <name>` (also `docker compose up <name>`)
Arguments: `--file <path>` (a compose file under the roots, for a stack that has none by the rule), `--pull`. Starts the `stack-up` operation (needs `docker:admin`): a `progress` block `Deploying stack <name>` whose label follows the last line of compose's output; final label `Deployed stack <name>` (done), or `Could not deploy stack <name>` (tone `error`) followed by the error text (`Error: compose exited with code <n>`) and the log as a `code` block (title `Compose output`); exit 1 on failure. Errors before it starts are the REST ones (`stack <name> has no compose file under composeRoots`, `container <name> is protected`, `the docker compose CLI was not found on this server`, `no composeRoots are set`).

### `docker stacks down <name>`
Arguments: `--volumes` (`-v`, a stack with a compose file: `compose down --volumes`), `--yes`. Confirm "Remove the containers and networks of stack <name>?" (with `--volumes`: "Remove the containers, networks and volumes of stack <name>?"); declined: info "Not removed." Then success `Removed containers: <a, b>` and `Removed networks: <a>` (each only when not empty), one error line `Error: <container|network> <name>: <message>` `--volumes` for a stack without a compose file is refused before the confirm: `Error: volumes needs a compose file` (exit 1).
per failure; exit 1 when any failed. A stack with a protected container, running or not: `Error: container <name> is protected`, nothing done. When the stack has hidden containers they and the stack's networks are left alone (no `Removed networks` line).

### `docker stacks rm <name>`
Arguments: `--yes`. Confirm "Delete the compose file of stack <name>?"; declined: info "Not removed."; success `Deleted the compose file of stack <name>`. Errors: `stack <name> still has containers`, `stack <name> has no compose file under composeRoots`.

### `docker volumes` (alias `volume`), `volumes inspect <name>`, `volumes create <name>`, `volumes rm <name...>`, `volumes prune`
`volumes`: `--json`; table Name, Driver, Stack, In use (bool), Created (datetime); `rowCommands` `docker volumes inspect <name>`; empty: info "No volumes." `inspect`: key-value Name, Driver, Mountpoint, Created (datetime), Stack, In use (bool), Labels (tags of `key=value`), then a table Container, ID (12 characters) when visible containers mount the volume (`--json`: the route's answer, with `containers`).
`create`: `--driver <d>` (`-d`); success `Created volume <name>`. `rm`: `--force`, `--yes`; confirm "Remove volume <a>?" / "Remove volumes <a, b>?"; declined info "Not removed."; a line per volume `<name>: removed` / `Error: <name>: <message>`.
`prune`: `--yes`; confirm "Remove every unused volume?"; declined info "Nothing removed."; success `Removed <n> volume(s), reclaimed <size>`.

### `docker networks` (alias `network`), `networks inspect <name>`, `networks create <name>`, `networks rm <name...>`, `networks prune`
`networks`: `--json`; table Name, Driver, Scope, Subnets (tags), Containers (number), Stack; `rowCommands` `docker networks inspect <name>`. `inspect`: key-value Name, ID (12), Driver, Scope, Internal (bool), Created (datetime), Subnets (tags),
Stack, Built-in (bool), then a table Container, IP when containers are attached. `connect <network> <container>`: `--alias <a>` (repeatable), success `Connected <container> to <network>`; `disconnect <network> <container>`: `--force`, success `Disconnected <container> from <network>`; a missing value is `Error: name a network and a container: docker networks connect|disconnect <network> <container>`; refusals are the REST texts (`<name> is a built-in network` for a built-in network other than `bridge`, `container <name> is protected`, `no such container: <ref>`, `network <name>: driver <driver> needs the allowPrivileged setting`). `create`: `--driver <d>` (`-d`), `--internal`, `--subnet <cidr>`; success `Created network <name>`. `rm`: `--yes`; confirm "Remove network <a>?" / "Remove networks <a, b>?"; declined
info "Not removed."; a line per network (`<name>: removed` / `Error: <name>: <message>`, a built-in one: `bridge is a built-in network`). `prune`: `--yes`; confirm "Remove every unused network?"; declined info "Nothing removed."; success `Removed <n> network(s)`. The plugin removes the unused custom networks itself (never the engine's prune): a network no running container is on, and that no hidden or protected container (running or not) is attached to.

### `docker registries` (alias `registry`), `docker login <server>`, `docker logout <server>`
All `docker:admin`. `registries`: `--json` (`{ registries }`); table Server, Username, Added by (key `addedBy`), Updated (datetime), no row commands; empty: info "No registries."
`login <server>`: `--username <u>`; a missing server is `Error: name a registry: docker login <server>`; `--password` is refused (`Error: docker login has no --password flag: it asks for the password`); an invalid server is the 400 text (`server must be a registry host name, for example ghcr.io`); read-only mode is refused before asking; a request that cannot answer prompts (`/execute`, MCP) is `Error: docker login needs an interactive terminal`, exit 1 (nothing asked). Prompts, in order: `input` "Username" (skipped with `--username`; an empty or cancelled answer is `Error: a username is required`), `password` "Password" (an empty or cancelled answer is `Error: a password is required`). Then the login is checked with the engine of `--host` and added (or, for a server that is already there, updated): success `Logged in to <server> as <username>`; a refusal is `Error: login to <server> failed: <engine message>`, exit 1, nothing stored. The password is never written to the output.
`logout <server>`: `--yes` (`-y`); a missing server is `Error: name a registry: docker logout <server>`, an unknown one `Error: no such registry: <server>` (before the confirm); confirm "Remove the login to <server>?" (the normalized server); declined: info "Not removed."; success `Removed the login to <server>`.

### `docker system`, `system info`, `system df`, `system events`
`system`: `heading` "The Docker engine: info, disk usage, events" and the sub-command table. `info` (`--json`): key-value Host, Engine, API version, OS, Kernel, Architecture, CPUs (number), Memory (bytes), Name, Storage driver, Root directory,
Containers (`<running> running, <paused> paused, <stopped> stopped`), Images (number). `df` (`--json`): table Type (Images, Containers, Volumes, Build cache), Count (number), Size (bytes), Reclaimable (bytes).
`events` (events of other types that name a hidden container in their attributes are left out): `--since <30s|10m|1h|1d|ISO>` (default 1h, at most 1 day), `--follow` (`-f`), `--json`; table Time (datetime), Type, Action, Name (the name, else the first 12 characters of the id), newest first; empty: info "No events."; `--follow` then writes a table per batch of new events.

## http

Exists in all three servers (Python `src/qodalis_cli/processors/cli_http_command_processor.py`, .NET `src/Qodalis.Cli/Processors/CliHttpCommandProcessor.cs`). Needs `http:request`.

### `http`
Source: `src/processors/cli-http-command-processor.ts`. Node only: no.
Arguments: none (sub-commands `get`, `post`; unlisted sub-commands are refused by the framework).
--json: none.
Blocks, in order: none on success (there is no success).
Prompts: none.
Errors (style error, exit 1): "Error: usage: http get|post <url> [--body <json>] [--headers]" (always: `http` alone).
Exit codes: 1.
Behaviour change: was the plain text `Usage: http get|post <url> [--body <json>] [--headers]` with exit 0.

### `http get`, `http post`
Source: `src/processors/cli-http-command-processor.ts`. Node only: no.
Arguments: positional `<url>` (the first positional); `get`: flag `--headers` (boolean, present = on); `post`: `--body` (string, alias `-b`, sent as is with `Content-Type: application/json`), `--headers`.
Not converted, on purpose: they keep `handleAsync` (used by `/execute` and MCP) and `handleStreamAsync` (used by `/execute/stream`). The stream route runs an output method before `handleStreamAsync`, so an output method would stop them streaming; the streamed output is unchanged. Timeout 30 s (and the request's abort).
`/execute/stream` (handleStreamAsync), events in order, all `text` blocks:
1. `{ type: text, value: "Fetching <METHOD> <url>...", style: info }`
2. `{ type: text, value: "Status: <status>" }`
3. `{ type: text, value: "Content-Type: <content-type or unknown>" }`
4. with `--headers`: `{ type: text, value: "Headers:" }`, then one `{ type: text, value: "  <name>: <value>" }` per response header
5. `{ type: text, value: <body> }` (JSON content types pretty-printed with 2 spaces when it parses, then cut to 5000 characters)
Done `exitCode` 0. On a network error / timeout: `{ type: text, value: "Error: <message>", style: error }`, exit 1. Without a URL: `{ type: text, value: "Usage: http get <url>" }` (post: `Usage: http post <url> --body '{"key":"value"}'`), exit 1, no style.
`/execute` and MCP (handleAsync): one `text` block, no style, exit 0 always: `Status: <status>\nContent-Type: <type>` + (with `--headers`) `\nHeaders:` + `\n  <name>: <value>` per header + `\n\n<body as above, cut to 5000>`. Network error: the text `Error: <message>` (exit 0). Without a URL: the text `Usage: http get <url>` / `Usage: http post <url> --body '{"key":"value"}'` (exit 0).
Behaviour change: none.

## Core and demo processors

In the Node server these live in `demo/src/processors/` (the demo server registers them; `src/processors/` only holds `http`). All exist in Python (`demo/processors/`) and .NET (`demo/Processors/`). Each one-value command writes exactly one `text` block without a style, the same text as before. Every usage or validation message is now an error (style error, exit 1).

### `echo`
Source: `demo/src/processors/cli-echo-command-processor.ts`. Node only: no.
Arguments: the positional text (value required); quoted words keep their spaces, quotes removed, words joined with one space (`getPositionalText`).
--json: none.
Blocks, in order:
1. `text` "<the text>" (empty string when nothing was given)
Errors: none. Exit codes: 0.
Behaviour change: none.

### `hash`
Source: `demo/src/processors/cli-hash-command-processor.ts`. Node only: no.
Arguments: positional text; flag `--algorithm` (string, alias `-a`, default `sha256`, one of `md5`, `sha1`, `sha256`, `sha512`, compared lowercased).
--json: none.
Blocks, in order:
1. `text` "<algorithm>: <hex digest of the UTF-8 text>" (e.g. `md5: 900150983cd24fb0d6963f7d28e17f72`)
Errors (style error, exit 1):
- "Error: usage: hash <text> [--algorithm sha256]" (no text)
- "Error: unsupported algorithm: <algorithm>. Supported: md5, sha1, sha256, sha512"
Exit codes: 0 ok, 1 errors above.
Behaviour change: was `Usage: hash <text> [--algorithm sha256]` and `Unsupported algorithm: <a>. Supported: ...` as plain text with exit 0.

### `base64` (alias `b64`), `base64 encode` (alias `enc`), `base64 decode` (alias `dec`)
Source: `demo/src/processors/cli-base64-command-processor.ts`. Node only: no.
Arguments: positional text.
--json: none.
Blocks, in order:
1. `encode`: `text` "<Base64 of the UTF-8 text>"; `decode`: `text` "<the decoded bytes as UTF-8>"
Errors (style error, exit 1):
- `base64` alone: "Error: usage: base64 encode|decode <text>"
- `base64 encode` without text: "Error: usage: base64 encode <text>"
- `base64 decode` without text: "Error: usage: base64 decode <base64string>"
- `base64 decode` when decoding throws: "Error: Invalid Base64 input" (Node's decoder never throws; the other servers may)
Exit codes: 0 ok, 1 errors above.
Behaviour change: the three usage texts were `Usage: ...` with exit 0; `Error: Invalid Base64 input` now exits 1.

### `hello`
Source: `demo/src/processors/cli-hello-command-processor.ts`. Node only: no.
Arguments: flag `--name` (string, alias `-n`, default `World`), else the positional text, else `World`.
Blocks, in order:
1. `text` "Hello, <name>!"
Errors: none. Exit codes: 0. Behaviour change: none.

### `time`
Source: `demo/src/processors/cli-time-command-processor.ts`. Node only: no.
Arguments: flag `--utc` (boolean, present = on); `--format` (string, alias `-f`, default `yyyy-MM-dd HH:mm:ss`; accepted, not used).
Blocks, in order:
1. `text` "UTC: <ISO 8601 with milliseconds, e.g. 2026-12-03T20:15:00.123Z>" with `--utc`, else "Local: <the server's locale date and time>"
Errors: none. Exit codes: 0. Behaviour change: none.

### `math`, `math add`, `math multiply`
Source: `demo/src/processors/cli-math-command-processor.ts`. Node only: no.
Arguments: `add` / `multiply`: flags `--a` and `--b` (number, required).
Blocks, in order:
1. `text` "<a> + <b> = <sum>" / "<a> * <b> = <product>" (numbers as JavaScript prints them: `2 * 3.5 = 7`)
Errors (style error, exit 1):
- `math` alone: "Error: usage: math add|multiply --a <number> --b <number>"
- "Error: --a and --b must be numbers" (either is not a number)
Exit codes: 0 ok, 1 errors above.
Behaviour change: `math` alone was `Usage: math add|multiply --a <number> --b <number>` with exit 0; the number error now exits 1.

### `status`
Source: `demo/src/processors/cli-status-command-processor.ts`. Node only: no.
Arguments: none.
Blocks, in order:
1. `key-value`: Server (status, value `Running`, tones {Running: success}), Uptime (duration, the process uptime in whole milliseconds), OS (text, `<os type> <os release>`, e.g. `Darwin 27.2.0`), Node (text, the runtime version, e.g. `v22.11.0`). The other servers name the runtime entry after their runtime, as their text does today: .NET `.NET` (`Environment.Version`), Python `Python` (`sys.version.split()[0]`); Python's status text today differs (Server name, Python, Platform, Status) and should move to these four keys in this order (Server, Uptime, OS, Python).
Errors: none. Exit codes: 0.
v1 plain text: `Server: Running`, `Uptime: 5m 3s` (formatCell duration), `OS: ...`, `Node: v22...`.
Behaviour change: `Uptime: <seconds>s` is now a duration (shown `12 s`, `5m 3s`, `2h 5m`, ...).

### `system`
Source: `demo/src/processors/cli-system-command-processor.ts`. Node only: no.
Arguments: none.
Blocks, in order:
1. `key-value`: Hostname (text), OS (text, `<type> <release>`), Architecture (text, e.g. `arm64`), CPU cores (number, logical cores), Memory free (bytes, raw byte count), Memory total (bytes, raw byte count), Node.js (text, runtime version), Server uptime (duration, ms since the processor module loaded).
Errors: none. Exit codes: 0.
v1 plain text: `Hostname: ...`, `OS: ...`, `Architecture: ...`, `CPU cores: 10`, `Memory free: 3.2 GB`, `Memory total: 32.0 GB`, `Node.js: v22...`, `Server uptime: 2h 5m`.
Behaviour change: `CPU Cores` is now `CPU cores`; `Memory: X GB free / Y GB total` is split into Memory free / Memory total (bytes, formatted by the client); `Server Uptime: 1h 2m 3s` is now `Server uptime` as a duration.

### `demo`, `demo output`
Already on the output method before this change (`demo/src/processors/cli-demo-command-processor.ts`); not touched.
