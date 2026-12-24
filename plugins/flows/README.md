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

YAML, import and definition files are added by later slices of this plugin.
