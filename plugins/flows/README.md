# @qodalis/cli-server-plugin-flows

Flows for the Qodalis CLI server: automations of one trigger (manual, event, schedule) and steps that run commands,
call HTTP APIs, publish events, notify, wait and branch. A flow is a draft you edit and published versions that run;
runs are durable (retries, waits, history survive a restart). Built in the Console's Flows page, through the API, or in
code.

## Install

```ts
import { createCliServer } from '@qodalis/cli-server-node';
import { CliFlowsBuilder } from '@qodalis/cli-server-plugin-flows';

const { app, builder, mountPlugin } = createCliServer({ /* ... */ });
mountPlugin(
    new CliFlowsBuilder()
        .useMemory() // or .useDatabase(databasesPlugin, 'main')
        .setExecutor(() => builder.pluginServices.get('commands.executor'))
        .setNotifications(() => builder.notifications)
        .build(),
);
```

Or as a plugin entry: `builder.addPlugin(flowsEntry, { database: 'main' })` (the same package installed from the Plugin
store). Add the jobs plugin before it to run schedule triggers and the daily prune job (`flows:prune-runs`).

## Settings

| Key | Default | What it does |
|---|---|---|
| `database` | empty | A database of the databases plugin keeping flows and runs (tables `QcliFlow*`, migration source `qcli-flows`); empty: in memory, lost on a restart (the Console shows a notice) |
| `definitionFiles`, `definitionDirectory`, `definitionMode` | empty, empty, `code` | Flows from `*.flow.yaml` files (a later slice) |
| `httpAllowedHosts` | empty | Hosts the HTTP step may call (`*.example.com` allowed); empty: any public host |
| `maxRunSeconds` | 86400 | A run older than this ends `timed_out` |
| `runRetentionDays` | 30 | Finished runs older than this are deleted daily |
| `workerIntervalMs` | 2000 | How often an instance looks for runs to advance |
| `maxParallelRuns` | 10 | Runs one instance advances at a time |

Options of code: `steps` (host step types, `<prefix>.<name>`, not `trigger.`, `control.` or `action.`), `secrets` (a map or
function for `secrets.<NAME>`), `configure(builder)`.

## Permissions

`flows:read` (see everything, reach the API), `flows:edit` (create, edit, duplicate, delete), `flows:publish` (publish,
enable, disable), `flows:run` (run, cancel, retry), `flows:admin` (definition sources, pruning). The API gate only needs
`flows:read`; the service checks the finer permission per action, so a `flows:run`-only token can run but not edit.

## A first flow with curl

```bash
BASE=http://localhost:8047/api/v1/qcli/flows
curl -s $BASE/steps | head -c 300                     # the step catalog (ETag; 304 on If-None-Match)
curl -s -X POST $BASE -H 'content-type: application/json' -d '{
  "name": "hello", "title": "Say hello",
  "definition": { "schema": 1,
    "nodes": [
      { "id": "trigger", "type": "trigger.manual", "config": {} },
      { "id": "greeting", "type": "control.set", "config": { "values": { "text": "Hello, {{ coalesce(trigger.input.name, '"'"'world'"'"') }}!" } } },
      { "id": "done", "type": "control.end", "config": { "output": { "greeting": "{{ vars.text }}" } } } ],
    "edges": [
      { "id": "e1", "from": "trigger", "to": "greeting", "port": "out" },
      { "id": "e2", "from": "greeting", "to": "done", "port": "out" } ] } }'
curl -s -X POST $BASE/hello/publish -H 'content-type: application/json' -d '{}'
curl -s -X POST $BASE/hello/run -H 'content-type: application/json' -d '{"input":{"name":"Ana"}}'   # { "runId": "..." }
curl -s $BASE/runs/<runId>                             # status, output, state
```

Errors are `{ "error": "<code>", "message": "...", "field"?: "..." }` with details (for example `issues` of an invalid
definition). Lists are `{ items, total }`.

## Flows as YAML

YAML is how flows are written by hand, shown as code and moved between servers; the server owns the format (reader,
writer and the JSON Schema), so every server writes the same bytes.

```yaml
name: big-orders
title: Tell sales about big orders
enabled: true
permissions: [messaging:send]
variables:
  region: eu
trigger:
  type: event
  event: store:order.created
  filter: data.total > 100
steps:
  - id: is_vip
    type: if
    condition: trigger.data.total > 1000
    then: tell_sales
    else: done
  - id: tell_sales
    type: messaging.send
    with:
      channel: email
      to: sales@example.com
      subject: Big order {{ trigger.data.id }}
    retry:
      times: 2
      delay: 30s
      strategy: exponential
    timeout: 1m
    on_error: done
  - id: done
    type: end
```

- **Keys of a document**, in this order when written: `name`, `title`, `description`, `enabled`, `permissions`,
  `variables`, `limits` (`max_concurrent_runs`, `overlap`, `max_queued`), `trigger`, `steps`, `layout`.
- **Types**: the built-in ones have short names (`set`, `if`, `switch`, `wait`, `command`, `http`, `publish_event`,
  `notify`, `end`, `fail`; triggers `manual`, `event`, `schedule`); the full names (`control.if`) are read too. A plugin's
  step keeps its full name.
- **Settings** of a built-in type are written on the step in snake_case (`expect_status`); a plugin step's are under
  `with`, as the plugin names them.
- **Wiring**: without `next` a step goes to the following step in the list (the last one ends the flow); `next: <id>` or
  `next: end` says otherwise. `if` has `then` and `else`; `switch` a `cases` map (`case: step`) and `default`; `on_error` is a
  step id, `continue` or `fail`. The trigger goes to the first step unless it says `next`. `end` is not a usable step id.
- Plain scalars are read by the YAML 1.2 core rules (`yes`, `no`, `on` and `1_000` are strings). Anchors, aliases, tags
  and merge keys are refused (`yaml_unsupported`), as duplicate keys and texts over 256 KB. JSON is YAML, so it reads too.
- Errors are `{ line, column, code, message }` pointing at the key or value at fault.

**API**: `GET /flows/schema` (the JSON Schema of a document, built from the step types available now; `ETag`),
`POST /flows/yaml/check` (`{ yaml }` → `{ flows, errors }`, never writes), `POST /flows/yaml` (`{ name?, title?,
description?, enabled?, definition }` or `{ ids }` → `{ yaml }`), `POST /flows/import` (`{ yaml, overwrite? }` → `{ flows:
[{ id, name, created }] }`; all flows or none; new flows are drafts, disabled, unless the text says `enabled: true`, which
publishes and enables them and needs `flows:publish` and every permission the flow lists; `overwrite` replaces the draft of
a flow made in the Console; a flow of a file or of code is never overwritten). Bodies are at most 256 KB.

**Terminal**: `flows check --definition <yaml>`, `flows export <name> [--json]`, `flows show <name> --yaml`,
`flows import --definition <yaml|json> [--overwrite]`. **MCP**: `flows_schema`, `flows_check_yaml`, `flows_import`,
`flows_export`, and `flows_save_draft` accepts `yaml` instead of `definition`.

## Terminal

```
flows list [--q text] [--enabled true|false] [--skip n] [--take n] [--json]
flows show <name> [--yaml] | flows validate <name> | flows steps
flows check --definition '<yaml>' | flows export <name> | flows import --definition '<yaml|json>' [--overwrite]
flows publish <name> [--note text] | flows enable <name> | flows disable <name>
flows duplicate <name> --as <new-name>
flows delete <name> --yes [--force]
flows run <name> [--input '<json>'] [--draft] [--wait]     # --wait: the final status; exit code 1 unless completed
flows runs [--flow name] [--status s] [--skip n] [--take n] | flows runs show|cancel|retry <id>
flows runs prune --older 30d --yes
```

Every command has `--json` (the service's answer, as the API gives it). Each sub-command declares its
`requiredPermissions` (read commands `flows:read`, `duplicate` and `delete` `flows:edit`, `publish`, `enable`, `disable`
`flows:publish`, `run`, `runs cancel` and `retry` `flows:run`, `runs prune` `flows:admin`); the bare `flows` and `flows runs`
list and are checked by the service.

## MCP

With MCP enabled on the server the plugin adds: `flows_list`, `flows_get`, `flows_steps`, `flows_validate`,
`flows_save_draft` (a definition object), `flows_publish`, `flows_set_enabled`, `flows_run` (`wait: true` waits up to 60
seconds and returns the steps' statuses), `flows_runs`, `flows_run_get` (with its first 100 steps), `flows_run_retry`,
`flows_run_cancel`. They need the permissions of the matching API routes; there is no delete tool.

## Development

`npm run copy-console` embeds the Console page from `@qodalis/console-module-flows`, the sibling `qodalis-console`
checkout, or the folder named by `FLOWS_CONSOLE_DIST` (a build with `extension.js`, e.g. a Console worktree's
`modules/flows/dist`).

Definition files and sources (`*.flow.yaml` read from disk) are added by a later slice of this plugin.
