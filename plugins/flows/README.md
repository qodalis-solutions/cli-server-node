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

## Terminal

```
flows list [--q text] [--enabled true|false] [--skip n] [--take n] [--json]
flows show <name> | flows validate <name> | flows steps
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

YAML, import and definition files are added by later slices of this plugin.
