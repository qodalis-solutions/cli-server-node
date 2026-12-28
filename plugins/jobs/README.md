# @qodalis/cli-server-plugin-jobs

Background job scheduling plugin for [Qodalis CLI Server (Node.js)](https://github.com/qodalis-solutions/cli-server-node). Provides cron and interval-based job scheduling, execution history, retry policies, and a REST API for management.

## Install

```bash
npm install @qodalis/cli-server-plugin-jobs
```

## Quick Start

1. Implement `ICliJob`:

```typescript
import { ICliJob, ICliJobExecutionContext } from '@qodalis/cli-server-abstractions';

export class HealthCheckJob implements ICliJob {
    async executeAsync(context: ICliJobExecutionContext, signal: AbortSignal): Promise<void> {
        context.logger.info('Running health check...');
        // your logic here
        context.logger.info('Health check passed');
    }
}
```

2. Build the plugin and mount it:

```typescript
import { CliJobsBuilder } from '@qodalis/cli-server-plugin-jobs';

const jobsPlugin = new CliJobsBuilder()
    .addJob(new HealthCheckJob(), {
        name: 'health-check',
        description: 'Periodic health check',
        group: 'monitoring',
        tags: ['health', 'nightly'],
        interval: '30s',
    })
    .build(); // mountPlugin hands it the server's event bus; or build(eventBus)

// Using createCliServer:
mountPlugin(jobsPlugin);

// Or on an existing Express app:
app.use(jobsPlugin.prefix, jobsPlugin.router);

await jobsPlugin.scheduler.start();
```

## Events

Job events are published on the server's event bus (`createCliServer().eventBus`) with audience `jobs:read`, and
reach the events WebSocket as flat messages (`{ "type": "job:completed", "timestamp": "…", "jobId", "executionId", "duration" }`):

| Type | Fields | Published by |
|---|---|---|
| `job:started` | jobId, executionId | scheduler |
| `job:completed` | jobId, executionId, duration | scheduler |
| `job:failed` | jobId, executionId, error | scheduler |
| `job:cancelled`, `job:timed_out` | jobId, executionId | scheduler |
| `job:retrying` | jobId, executionId, attempt, maxRetries, delayMs | scheduler |
| `job:paused`, `job:resumed`, `job:stopped` | jobId, status (`paused`, `active`, `stopped`) | scheduler |
| `job:triggered` | jobId | REST API (`POST /:id/trigger`) and MCP `jobs_trigger` |
| `job:updated` | jobId | REST API (`PUT /:id`) |
| `job:runs-deleted` | jobId, executionId (one run) or count (bulk) | REST API and MCP `jobs_delete_runs` |

`build()` takes the bus, or a function broadcasting raw messages (kept for compatibility; the plugin then keeps it).
Built with neither, the plugin gets the server's bus from `mountPlugin` (`jobsPlugin.setEventBus(bus)`). The
scheduler's `setEventBus(bus)`, `eventBus` and `publishEvent(type, data)` are public, for hosts with their own API.

## Configuration Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `id` | `string?` | Name | Stable id for the API, history and saved state (`name-2`, `name-3`, ... for duplicate names; a duplicate explicit id throws) |
| `name` | `string?` | Class name | Job display name |
| `description` | `string?` | Name | Human-readable description |
| `group` | `string?` | — | Logical grouping |
| `tags` | `string[]?` | `[]` | Free-form labels to filter jobs by (`country:ro`, `bank`): each 1-64 characters without commas, at most 20, trimmed, duplicates (ignoring case) dropped. Job info always carries `tags` |
| `schedule` | `string?` | — | Cron expression (5-field) |
| `interval` | `string?` | — | Fixed interval (`30s`, `5m`, `1h`, `1d`); the next run is the last run plus the interval, across restarts and pauses (right away when that has passed) |
| `runOnStart` | `boolean` | `false` | Run when the scheduler starts unless the job ran recently: an interval job when it never ran or its next run is due, a cron job when it never ran or missed an occurrence since its last run, a job without a schedule on every start. Not for paused or stopped jobs; it takes a run slot like any due run |
| `enabled` | `boolean` | `true` | Whether the job starts active. `false` keeps it stopped whatever state was saved; otherwise a saved pause or stop (made from the API) is kept across restarts |
| `maxRetries` | `number` | `1` | Retry count on failure |
| `timeout` | `string?` | — | Max execution duration (same format as interval); a run past it ends as `timed_out`, a run cancelled by hand as `cancelled` |
| `maxConcurrentRuns` | `number` | `1` | Up to this many runs of the job at the same time (integer >= 1) |
| `overlapPolicy` | `string` | `skip` | What a due run does when `maxConcurrentRuns` runs are going: `skip`, `queue`, or `cancel` (see below) |
| `history` | `object?` | — | This job's history limits (`maxAge`, `maxRunsPerJob`, `failedMaxAge`, `failedMaxRunsPerJob`), replacing the global ones field by field, or `keepAll: true` to keep every run (see [History retention](#history-retention)) |

## History retention

The scheduler keeps every run unless history retention is configured (opt-in, off by default). Set it on the plugin:

```typescript
const jobsPlugin = new CliJobsBuilder({
    history: {
        maxAge: '30d',            // delete runs older than this
        maxRunsPerJob: 500,       // keep at most this many runs per job (the newest)
        failedMaxAge: '90d',      // optional: failed runs kept longer
        failedMaxRunsPerJob: 100, // optional: failed runs counted on their own
        pruneInterval: '6h',      // how often to prune (default 1 day)
    },
})
    .addJob(new FetchJob(), { name: 'fetch', interval: '30m', history: { maxRunsPerJob: 50 } })
    .addJob(new ReportJob(), { name: 'monthly-report', schedule: '0 0 1 * *', history: { keepAll: true } })
    .build();
```

`setHistory({ ... })` on the builder does the same, and `new CliJobScheduler(storage, { history })` for a scheduler
of your own. Durations are interval strings (`30s`, `5m`, `6h`, `30d`) or milliseconds; counts are integers >= 1;
an invalid value throws when the plugin is built or the job registered.

- A run is deleted when it breaks any limit that is set. Failed runs (status `failed`) use `failedMaxAge` and
  `failedMaxRunsPerJob` when set, else `maxAge` and `maxRunsPerJob`. With `failedMaxRunsPerJob`, failed runs are
  counted on their own and the other runs against `maxRunsPerJob`; without it every run counts against `maxRunsPerJob`.
- A job's own `history` replaces the global limits field by field; `keepAll: true` keeps every run of the job.
- Running runs and the latest run of each job are never deleted. Runs of jobs no longer registered follow the global limits.
- Pruning is the built-in job `jobs:prune-history` (group `system`, tag `system`, every `pruneInterval`, and on start when it never ran or its next run is due), registered
  only when some retention is configured (globally or on a job). Each run records how many runs it deleted in its
  `deleted` property and its log. It can be paused, resumed and triggered like any job; its own history follows the
  global limits. `scheduler.pruneHistoryAsync()` prunes once from the host's code.

Job info (`GET /`, `GET /:id`, MCP `jobs_list` / `jobs_get`) carries the limits that apply to each job as
`historyRetention`, or `null` when none do:

```json
{ "maxAge": "30d", "maxRunsPerJob": 50, "failedMaxAge": "90d", "failedMaxRunsPerJob": null, "overridden": true, "keepAll": false }
```

### Changing the retention at runtime

The plugin result carries the `jobs` [config provider](../../README.md#config-providers) (`configProviders`, registered
by `mountPlugin`): section `history` with `maxAge`, `maxRunsPerJob`, `failedMaxAge`, `failedMaxRunsPerJob`
(durations such as `30d`, counts >= 1; empty keeps every run) and `pruneInterval` (read-only). A change applies to the
next prune (`scheduler.setHistoryDefaults(limits)`, which also registers and starts `jobs:prune-history` when no
retention was set before) and is kept in the server's config store, so it survives a restart with a file, database or
Redis store. Jobs with their own `history` options keep them. `new CliJobsBuilder().setConfigStore(store)` gives the
provider a store of its own instead of the server's default one (the host's `config.stores.jobs` still wins).

```text
config set jobs.history.maxAge 30d
```

## Concurrent runs

A **run** holds one of the job's `maxConcurrentRuns` slots from its start until it ends, its retries and the delays
between them included, so a timer tick or a trigger during a retry delay never starts a second run. Taking a slot is
atomic: due runs at the same moment (timer ticks, triggers, the run on start) never exceed the limit. When the job
is full, the overlap policy decides:

- `skip`: the due run is dropped; a trigger answers 409 `JOB_ALREADY_RUNNING`.
- `queue`: one run is queued and starts when a slot frees. Queued runs coalesce: several due runs while full make
  one more run, not a backlog. A trigger answers `{ "message": "Job queued", "queued": true }`.
- `cancel`: the oldest running run is cancelled, and the new run starts once that run has ended, so the limit is
  never exceeded. Meanwhile the job is `queued`, and further due runs merge into the waiting one.

Lowering `maxConcurrentRuns` cancels nothing: new runs start once the count is below the limit; raising it starts a
queued run. `POST /:id/cancel` cancels every running run and drops a queued one; `stop` does the same and disables
the schedule; a run cancelled by hand ends as `cancelled`, never `timed_out`. Job info carries `maxConcurrentRuns`,
`runningExecutionIds` (the attempts executing now, oldest first; a run in its retry delay keeps its slot without an
entry), `activeRuns` (the runs holding a slot now: from the moment the slot is taken, before the first attempt has an
execution id, through every attempt and retry delay, until it is released; a queued run is not counted, and a due run
starts only when `activeRuns` is below `maxConcurrentRuns`; use it, not `runningExecutionIds`, to tell idle from busy),
`currentExecutionId` (the newest of them, `null` when nothing is executing) and `queued`.

A cron job computes its next occurrence from the one that just fired, so a timer that fires a few milliseconds
early never runs an occurrence twice. On start, runs a previous process left `running` in the store are finished as
`cancelled` with the error `Interrupted: the server stopped during the run`, completed at their last log entry when
it is later than their start, else at their start. No events are published for them.

## REST API

All endpoints are mounted at the plugin's built-in prefix (`/api/v1/qcli/jobs`). A server with this plugin announces the server-side filters of `/stats` and `/executions` in `GET /api/v1/qcli/capabilities` as `jobs: { filters: ["search", "status", "tag", "group"] }`, which the Console reads before it sends filters instead of job ids.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/` | List the jobs; `?tag=a&tag=b` (repeatable or comma-separated) lists only those that have every tag, ignoring case |
| GET | `/executions` | Executions across jobs, newest first: `?job=a,b` (repeatable), `group=`, `tag=` (as in `/`), `search=` (case-insensitive substring of a job's id, name, description, group or a tag), `status=` (a job state: `active`, `running`, `paused`, `stopped`, `failing`, which picks the jobs, or a run status such as `completed`, `failed`, `cancelled`, `running`, which picks the runs), `since=` (ISO 8601), `limit=` (1-100), `offset=` → `{ items, total, limit, offset }`. The filters combine with AND, with `job=` and with each other, and are resolved on the server, so a filter matching 500 jobs sends no id list |
| GET | `/stats` | Run statistics for charts: `?since=&until=` (ISO 8601, default the last 24 hours), `buckets=` (1-200, default 24), `job=`, `search=`, `group=`, `tag=` as in `/executions` and `status=` (a job state only: `all`, `active`, `running`, `paused`, `stopped`, `failing`; anything else is 400) → `{ since, until, bucketMs, buckets: [{ start, succeeded, failed, cancelled, running }], totals, jobs }`; `totals` and each job carry counts, `successRate`, `avgDuration`, `p95Duration`, `maxDuration`, `lastFailureAt`, and each job its 12 latest runs (`recent`: `{ id, status, startedAt, duration }`, `id` being the execution id for `GET /:id/history/:execId`). Built from every run in the range, read page by page through the storage's execution query, so it works with any storage provider |
| GET | `/:id` | Get job details |
| POST | `/:id/trigger` | Trigger a run; answers at once, without waiting for it to finish: `{ "ok": true, "message": "Job triggered", "queued": false }`, or `{ "ok": true, "message": "Job queued", "queued": true }` when queued; 409 `JOB_ALREADY_RUNNING` when every slot is taken and the policy is `skip` |
| POST | `/:id/pause` | Pause scheduled execution |
| POST | `/:id/resume` | Resume a paused job |
| POST | `/:id/stop` | Stop job: cancel its runs, drop a queued one, disable the schedule |
| POST | `/:id/cancel` | Cancel every running run and drop a queued one; 409 `JOB_NOT_RUNNING` when idle |
| PUT | `/:id` | Update job options: `description`, `group`, `tags` (replaces them; `null` clears; invalid tags are 400 `INVALID_VALUE`), `schedule`, `interval`, `maxRetries`, `retryDelay`, `retryStrategy`, `timeout`, `overlapPolicy`, `maxConcurrentRuns` (integer >= 1, else 400 `INVALID_VALUE`) |
| GET | `/:id/history` | Paginated execution history |
| GET | `/:id/history/:execId` | Execution detail with logs |
| DELETE | `/:id/history/:execId` | Delete one run and its logs → `{ message: "Run deleted" }`; 404 `JOB_NOT_FOUND` / `EXECUTION_NOT_FOUND` (missing or another job's run), 409 `EXECUTION_RUNNING`, 501 `NOT_SUPPORTED` (the storage has no `deleteExecution`) |
| DELETE | `/:id/history` | Delete every finished run of the job, or only those with `?status=` (e.g. `failed`, as in the history filter) → `{ deleted: <count> }`; running runs are never deleted; 404 and 501 as above |

## Inside a job

The execution context has a `logger`, the run's own `properties` (saved with the execution whatever its outcome, returned by the history API, `/executions` and the `jobs_history` MCP tool) and `discard()`, which leaves a completed run out of the history (a frequent job that found nothing to do; failed runs are always kept):

```typescript
class DigestJob implements ICliJob {
    async executeAsync(context: ICliJobExecutionContext, signal: AbortSignal) {
        const due = await findDueDigests();
        if (due.length === 0) return context.discard();
        context.properties.sent = await sendAll(due, signal);
    }
}
```

`plugin.scheduler` (`ICliJobScheduler`) is for the host's own code: `jobs` (the registrations by id), `triggerAsync`, `pauseAsync`, `resumeAsync`, `stopJobAsync`, `cancelCurrentAsync`, `updateOptionsAsync`, `queryExecutions`, `deleteExecutionAsync` and `deleteExecutionsAsync` (the delete endpoints above; the bulk delete pages through the job's runs and deletes each finished one, the default `deleteFinishedJobExecutions` gives other schedulers).

## Custom Storage

By default, execution history is stored in memory. Provide a custom `ICliJobStorageProvider` for persistence (implement the optional `deleteExecution` so runs can be deleted, and so `context.discard()` works; without it the delete endpoints answer 501):

```typescript
const plugin = new CliJobsBuilder()
    .setStorageProvider(new MyDatabaseStorageProvider())
    .addJob(new HealthCheckJob(), { name: 'health-check', interval: '30s' })
    .build();
```

Besides the required methods, a storage may implement `queryExecutions(query)` (listing across jobs in one query; without it the scheduler merges the per-job listings), `pruneHistory(retention)` (the [history retention](#history-retention): per job, delete the runs past its age or count limits, never a running run or the job's newest run; database storages should delete set-based, e.g. the runs not among the newest N, `selectRunsBreakingRetention` does it for runs held in memory), `prune(before)` (delete the executions started before a date; the history retention falls back to it when `pruneHistory` is missing and every job has an age limit) and `deleteExecution(id)` (used by `discard()`; without it discarded runs are kept), and `summarizeExecutions(since, jobIds?)` (per job and status, the number of runs started since a time and the start of the newest one, without loading the runs; database storages use a `GROUP BY`; without it `summarizeJobExecutions(storage, since, jobIds)` reads the runs a page at a time and groups them). The in-memory storage implements all five.

Lists may leave the log entries out: `JobExecutionQuery.includeLogs` (default false) asks for them, and a storage that leaves them out sets `logCount` on each run (the API's `logCount` uses it). `getExecution` returns one run with its logs; the run detail endpoint, `server jobs logs` and the Console read logs through it, and the scheduler asks for the logs of the runs it finishes after a restart. The in-memory storage keeps the logs in its lists.

## Console page

The Qodalis Console's Jobs page is `@qodalis/console-module-jobs`, copied into this package at build
(`console/`, `npm run copy-console`: the sibling `qodalis-console/modules/jobs/dist`, else `cli-server-dashboard/modules/jobs/dist`,
else the npm package under its new or old name, `@qodalis/cli-dashboard-module-jobs`) and served at `/qcli/modules/jobs` (outside the API, so the Console loads it without a token); it shows for
users with `jobs:read`. The page also brings the Overview's job cards (active jobs, runs of the last 24 hours, failing jobs under "Needs attention") and command palette entries (jump to a job, search the jobs). `new CliJobsBuilder().setConsoleDir(dir)` serves another build, `setConsoleDir(false)` leaves the page out.

## Terminal commands

The plugin has no server-side command: the web CLI plugin [`@qodalis/cli-server-jobs`](https://www.npmjs.com/package/@qodalis/cli-server-jobs)
drives its REST API as `server jobs`. Permissions on a protected server: `jobs:read` for reading, `jobs:manage` for
changes.

| Command | Permission | Does |
|---|---|---|
| `server jobs list` (`ls`) | `jobs:read` | Jobs of every connected server (`--group`, `--tag`) |
| `server jobs info <name\|id>` | `jobs:read` | Schedule, retries, timeout, overlap policy, current and last run |
| `server jobs history <name\|id>` | `jobs:read` | Past runs: status, start, duration, attempt, error |
| `server jobs runs [--job <id>] [--status failed] [-n 20]` | `jobs:read` | The latest runs of every job, newest first (`GET /executions`) |
| `server jobs stats` | `jobs:read` | Runs of the last 24 hours: outcomes, success rate, average and p95 duration, per job (`GET /stats`) |
| `server jobs logs <name\|id>` | `jobs:read` | Log entries of the latest run, or of one run |
| `server jobs watch` | `jobs:read` | Job events live (Ctrl+C stops) |
| `server jobs trigger <name\|id>` | `jobs:manage` | Runs a job now |
| `server jobs pause <name\|id>`, `server jobs resume <name\|id>` | `jobs:manage` | Takes a job off its schedule, puts it back |
| `server jobs stop <name\|id>`, `server jobs cancel <name\|id>` | `jobs:manage` | Stops the job (schedule off, run cancelled), or cancels only the run in progress |
| `server jobs edit <name\|id>` | `jobs:manage` | Edits description, group, tags, schedule, retries, timeout, overlap policy |
| `server jobs history clear <name\|id> [--status failed] [--yes]` | `jobs:manage` | Deletes the finished runs of a job (`DELETE /{id}/history`); asks unless `--yes` |
| `server jobs history rm <name\|id> <run-id> [--yes]` | `jobs:manage` | Deletes one run (`DELETE /{id}/history/{execId}`); asks unless `--yes` |

History retention is also a setting: `config get jobs` / `config set jobs.history.<key> <value>` (core `config` command).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install jobs`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) builds the scheduler with the server's event bus and mounts it (API, MCP tools, Console page). Its settings are its own `jobs` config provider (run history retention).


The jobs themselves come from code (other plugins, the host): installed alone it runs the history prune job. Runs are
kept in memory; a storage provider needs the builder in code.

## License

MIT

## Time zone of a cron schedule

`timeZone` (an IANA name such as `Europe/Chisinau`) in the job options is the zone the `schedule` cron is evaluated in, across daylight
saving changes: `0 9 * * *` with `America/New_York` runs at 09:00 New York time all year. Default: the server's time zone. It applies to
the next run, the missed-run check at start, `updateOptionsAsync` and validation; job info (`GET /jobs`) shows `timeZone` for a cron job,
and `PUT /jobs/:id { "timeZone": "Europe/Chisinau" }` sets it like `schedule` (an unknown zone answers 400 `INVALID_TIME_ZONE`; `null` goes back to the server's zone).

## Jobs defined at runtime

Besides jobs added in code, the plugin keeps **jobs defined at runtime**: created in the Console, through the API, the terminal, MCP, or as `*.job.yaml` files. Each is registered in the scheduler as `def:<name>` and has an `origin`: `code` (the host's code), `ui` (Console, API, terminal, MCP, import) or `file` (read-only, follows its file).

```yaml
name: prune-flow-runs
title: Prune old flow runs
schedule: 0 3 * * *
time_zone: Europe/Bucharest
permissions: [commands:execute, flows:admin]
run:
  type: command
  commands: [flows runs prune --older 30d --yes]
retry: { times: 2, delay: 1m, strategy: exponential }
timeout: 10m
notify_on_failure: true
```

- **Kinds** (`run.type`): `command` (commands in order, `continue_on_error`), `http` (`method`, `url`, `headers`, `body`, `expect_status`; guarded against private addresses, `httpAllowedHosts`), `flow` (starts a published flow and waits for it; needs the flows plugin, cancelling the job run cancels the flow run) and, with the flows plugin, **any action**: `action.notify`, `action.publishEvent` (source `jobs`, the execution id as correlation id), every plugin, host and custom action step (`messaging.send`, `jobs.trigger`, `custom.<name>`, ...) whose ports are `out` or `out` and `error`; never a trigger or control step, and not `action.command`/`action.http` (they are the kinds `command` and `http`). Its settings go under `with`; the job's `permissions` must cover what the type needs.
- **Parameters** (`params`): the shared parameter list (`name`, `title`, `description`, `type` string|text|number|boolean|select|json, `required`, `default`, `options`). `POST /jobs/{id}/trigger`, `POST /jobs/definitions/{id}/test`, `jobs trigger <id> --params <json>`, `jobs definitions test <name> --params <json>` and the MCP tools `jobs_trigger` and `jobs_definitions_test` take `{ params }` (400 `invalid_input` with the field; defaults fill the rest); a scheduled, interval or event run uses the defaults, so a required parameter without a default on such a job is an issue at save. The run's properties record the values. A code job may declare `params` (`ICliJob.params`) and gets the checked values in `context.params`; `GET /jobs` carries `params` so the Console can build the trigger form.
- **Templates**: every text of `run` (not keys) is a template of the shared expression language over `{ params, job: { id, name }, run: { id }, event?, secrets? }` (`event` for an `on_event` job: `type`, `data`, `id`; `secrets` only with the flows plugin, masked in the log). It works without the flows plugin; a kind `flow` passes its templated `input`; `jobs.trigger` takes `params` for the job it starts.
- **When**: exactly one of `schedule` (cron, `time_zone`), `interval` (at least `10s`) or `on_event` (an event type or `namespace:*`, with an optional `filter` expression, which needs the flows plugin). None of them: manual only.
- **Identity and permissions**: a run executes as `job:<name>` with exactly the `permissions` listed. Saving needs `jobs:edit` (testing a definition and triggering need `jobs:manage`), and an editor cannot grant a permission they lack (403 `permission_escalation`). Files and the system are trusted.
- **Versions**: every save is a version (`definitionVersion` is recorded on each run); `expectedRevision` guards against lost updates (409 `conflict` with the current `revision`); a version can be restored (saved as a new one).
- **Storage**: `<dataDir>/jobs/definitions.json` (atomic writes) or, with the `database` setting (a SQL connection; empty: the default SQL connection, `none`: the file; or `useDatabase`/`useConnection`), the tables `QcliJobDefinitions` and `QcliJobDefinitionVersions` (migration source `qcli-jobs`).
- **Files**: `addJobFiles(globs)`, `addJobDirectory(dir)`, `addPackageJobs`, or the settings `definitionFiles` / `definitionDirectory` (relative to the data directory). A broken file keeps the last good job and raises the attention item `jobs.source` and the notification `jobs:source:<id>`; a removed file unregisters the job and keeps its history.
- **Notifications**: `notify_on_failure` raises `jobs:failed:<name>` after the last attempt and resolves it on the next good run.
- **Scheduler limits**: runtime jobs default to no retry, always have a timeout (default `5m`, at most `24h`), and `on_event` jobs are started by the event bus through the scheduler's manual trigger. The test route runs the job once directly (not in the history, no retries or overlap policy).

### Definitions API (`/api/v1/qcli/jobs/definitions`)

| Method | Path | Permission | Answer |
|---|---|---|---|
| GET | `/schema` | `jobs:read` | JSON Schema of a job and `kinds[{type,title,configSchema,available}]`, with an `ETag` |
| POST | `/yaml/check` | `jobs:read` | `{ jobs, errors }` with line and column |
| POST | `/yaml` | `jobs:read` | `{ yaml }` for a `definition` or `ids` |
| POST | `/import` | `jobs:edit` | 201 `{ definitions }` (all or none, `overwrite`) |
| GET, POST | `/` | read / edit | paged `{ items, total }` (`q`, `origin`); 201 the definition |
| GET, PUT, DELETE | `/{id}` | read / edit | the definition; update needs `expectedRevision`; 204 |
| POST | `/{id}/test` | `jobs:manage` | `{ status, duration, error?, logs }` |
| GET | `/{id}/versions[/{n}]` | `jobs:read` | versions |
| POST | `/{id}/versions/{n}/restore` | `jobs:edit` | the definition |

`{id}` is a name or `def:<name>`. Code jobs and file jobs answer 409 `code_job` on edit and delete. The jobs list and detail carry `origin`, `kind` and `definitionVersion`.

### Terminal and MCP

`jobs definitions list|show [--yaml]|create --definition|update|delete --yes|test|versions|restore <name> <n>|check|import [--overwrite]|export` (all with `--json`; `jobs:read`, `jobs:edit` for create, update, delete, restore and import, `jobs:manage` for test). MCP tools: `jobs_definitions_list`, `_get`, `_schema`, `_check_yaml`, `_save`, `_delete`, `_test`. Audit entries: `jobs.definition.create|update|delete|restore|import|test`.

## Flow step

With the flows plugin the jobs plugin adds the step `jobs.trigger` (config `job`, an id or a name; output `{ runId }`, the execution id; the flow must grant `jobs:manage`). See the flows plugin's README, "Add your own step".
