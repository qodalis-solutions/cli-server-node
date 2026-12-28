# @qodalis/cli-server-plugin-reports

Reports for the Qodalis CLI server: define a report once (datasets from pluggable data providers (the data explorer, code, or any a plugin adds), with a visual query builder; parameters; stats, tables and charts), view it in the Qodalis Console (a Reports page), download it (CSV, JSON, HTML,
SVG; XLSX and PDF with the `reports-xlsx` and `reports-pdf` store plugins) and send it on a schedule. Managed from the
Console, the web terminal (`reports`), MCP and the admin API. The contract shared with the Python and .NET servers is
`web-cli/docs/superpowers/specs/2026-12-19-reports-plugin-design.md`.

```bash
npm install @qodalis/cli-server-plugin-reports
```

## Use

From the plugin loader, next to the databases and jobs plugins (it picks the database, the scheduler, the data explorer
and messaging services from the server):

```ts
builder.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'app.db', name: 'main' });
builder.addPlugin(jobsEntry);
builder.addPlugin(reportsEntry, {
    database: 'main',
    publicBaseUrl: 'https://example.com', // links in messages
    dataSources: { 'app.stats': async (params, ctx) => ({ columns: ['plan', 'n'], rows: await statsFor(params.range) }) },
    reports: [{ id: 'app.plans', title: 'Plans', parameters: [], datasets: [{ id: 'plans', source: { provider: 'code', source: 'app.stats' } }], blocks: [{ id: 'by', type: 'chart', dataset: 'plans', chart: { kind: 'donut', x: 'plan', series: [{ column: 'n' }] } }] }],
    delivery: { deliver: (run, files, schedule) => myMailer.send(run, files) }, // for schedules with delivery { kind: 'hook' }
});
```

or in code with the builder:

```ts
mountPlugin(
    new CliReportsBuilder()
        .useDatabase(databases, 'main')
        .useJobs(jobsPlugin.scheduler)
        .useDataExplorer(() => dataExplorerService)
        .addDataSource('app.stats', handler)
        .addReport(definition)
        .useDelivery(hook)
        .build(),
);
```

| Setting (`reports.settings.<key>`) | Default | Meaning |
|---|---|---|
| `database` | empty | A SQL connection (kind `sql`); empty: the default SQL connection, also on a fresh install; `none`: in memory (lost on a restart). It keeps definitions, runs, schedules and favorites (`QcliReport*` tables, migration source `qcli-reports`). A server without the connections service reads a database name of the databases plugin; empty: in memory |
| `maxRows` | `50000` | Rows per dataset; more and the dataset is `truncated` |
| `timeoutSeconds` | `60` | Per run (every dataset shares it) |
| `runRetentionDays` | `30` | Stored runs and their files are deleted after this many days (at start and every hour) |
| `filesDir` | `""` | Export files, `<filesDir>/<runId>/<name>`; empty: `<dataDir>/reports/files` |
| `linkSecret` | `""` | HMAC key of download links; empty: generated once and kept in the reports database (`reports.linkSecret`), or in `<dataDir>/plugin-data/reports/link-secret` with the in-memory store |

Code options of the same names are their defaults; `publicBaseUrl`, `dataSources`, `exporters`, `reports`, `delivery`,
`background` (false in an API process, see below) and `configure(builder)` are read from code only.

## Definitions, datasets and runs

A report has parameters (`string`, `number`, `integer`, `boolean`, `date`, `datetime`, `dateRange`, `enum`, `multiEnum`),
datasets and blocks on a 12-column grid (`stat`, `table`, `chart`, `text`). A dataset reads through a **data provider**:
`source: { provider, source, query?, model?, options? }`, with at most one of `query` (a query in the provider's language)
and `model` (the visual builder; the provider compiles it). Two providers are built in:

- `data-explorer`: every source of the data explorer service. A **query** is SQL (or the source's language) with `@name`
  parameters (a `dateRange` `range` is bound as `@range_from` and `@range_to`); a **builder** model is compiled to SQL for the
  source's dialect (postgres, mssql, mysql, sqlite).
- `code`: a handler registered with `addDataSource(id, (params, ctx) => rows | { columns, rows }, info?)` (`info`: `title`,
  `description` and the `params` it understands). Writing reports on it needs `reports:admin`.

Any plugin or host adds more (an HTTP endpoint, Prometheus, a spreadsheet, ...) with `addDataProvider(provider)`, an
`IReportDataProvider`: `id`, `title`, `sources(caller?)`, `canUse(caller, source)`, `execute(request)` and optionally
`schema`, `compile` (builder), `validate`. It is added through the builder (`builder.addDataProvider`), the shared service
(`reports.addDataProvider`), the plugin option `dataProviders`, or, for a plugin that loads before reports, shared as
`reports.providers:<providerId>` (the provider, or a function taking `ICliReports` and returning it). A provider id
registered twice: the later replaces the earlier (logged). A provider removed after a report was saved fails only that dataset
(`unknown_source`). Reports saved before providers existed (`source.kind` `query`, `builder`, `handler`) are upgraded when read
and imported. `run.datasets` and every export follow the order of the definition. A `dateRange` value is a preset, a `{ from, to }` object (`to` exclusive) or the text `from..to` that people type (terminal
`--param range=2026-01-01..2026-01-31`, Console share links): there a date-only `to` is the last day **included** (the range ends at
the start of the next day in the run's time zone), while a `to` with a time stays exclusive.

A run reads sources with the plugin's access, not the
caller's (`reports:run` is enough to see the result), through the `data-explorer` service with origin `reports`.

Chart data (bucketing in the run's time zone, aggregation, split, top-N, percent) is computed by the server, so the
Console, the terminal and every export draw the same numbers. Runs are stored without rows; the rows and files are kept
only for runs that were exported or scheduled.

## API (`/api/v1/qcli/reports`)

Lists answer `{ items, total }` (`page`, `size`). Errors answer `{ error, code, ... }` with the codes `not_found`,
`invalid_definition` (`path`), `invalid_parameter` (`parameter`), `unknown_column` (`column`), `source_forbidden`,
`parameters_unsupported`, `unknown_source`, `builder_unsupported`, `query_unsupported`, `stale_version`, `code_report`, `source_error`, `not_reloadable`, `id_taken`, `jobs_unavailable`, `format_unavailable`,
`timeout`, `forbidden`, `link_expired`, `interrupted`, `no_worker`, `schedule_running`, `file_unavailable`.

| Method | Path | Permission |
|---|---|---|
| GET | `/?q=&category=&origin=&favorite=true` · `/categories` · `/{id}` · `/{id}/definition` | `reports:read` (+ the report's `requiredPermission`) |
| POST | `/` · `/import` · `/{id}/duplicate` · PUT `/{id}` (`version`, 409 when stale) · DELETE `/{id}` | `reports:write` |
| POST | `/preview` · `/compile` `{ provider, source, model }` → `{ query, language, parameters }` · GET `/providers` · `/sources?provider=` · `/sources/{provider}/{source}/schema` | `reports:write` (and the provider's right to use the source) |
| POST | `/{id}/run` · GET `/{id}/export?format=&params=&timeZone=&dataset=&block=` · POST `/{id}/export` `{ format, params, timeZone, dataset, block }` (202 when handed to a worker) | `reports:run` |
| GET | `/{id}/runs` · `/{id}/runs/{runId}` · `/{id}/runs/{runId}/export` · POST `.../link` · GET `/runs/{runId}` (a run handed to a worker) | `reports:read` / `reports:run` |
| GET, POST, PUT, DELETE | `/{id}/schedules[/{sid}]` · POST `/{id}/schedules/{sid}/run-now` | `reports:schedule` |
| PUT, DELETE | `/{id}/favorite` | `reports:read` |
| GET, POST | `/definition-sources` · `/definition-sources/{id}/reload` | `reports:admin` |
| GET | `/api/qcli/reports/files/{token}` | none (signed link) |

Permissions in the catalog: `reports:read`, `reports:run`, `reports:write`, `reports:schedule`, `reports:admin` (handler
data sources in UI reports). Saving, previewing, importing or compiling a report that uses a source needs the provider's right
to use it (`canUse`: for `data-explorer` the data explorer's right to query it; for `code` `reports:admin`; `source_forbidden` otherwise). Audit events: `reports.report.create|update|delete|import|duplicate`,
`reports.export`, `reports.schedule.create|update|delete|run`, `reports.link.create`. `/capabilities` has a `reports` block:
`{ formats, queuedFormats, schedules, delivery, builder, attachments }`.

## Exporters

| Format | Content |
|---|---|
| `csv` | One dataset (`dataset=`), or a zip with one CSV per dataset when several are usable; UTF-8 with BOM, RFC 4180, `,` (`separator=semicolon` for `;`) |
| `json` | The run |
| `html` | One self-contained page (stats, tables, inline SVG charts, text); no external URL, links in text show as `text (url)` |
| `svg` | One chart block (`block=`) |
| `xlsx`, `pdf`, `png` | The `reports-xlsx` and `reports-pdf` plugins add them with `reports.addExporter` |

**Spreadsheet formula protection (CSV and XLSX).** A cell whose column type is not `number`, `integer` or `boolean` and
whose text starts with `=`, `+`, `-`, `@`, a tab or a carriage return is written with a leading `'` in CSV (numbers and
booleans are written as they are). An XLSX exporter writes such a value as a **string cell**, never as a formula (typed
cells: numbers as numbers, dates as dates, everything else as strings, and no cell is ever created from text as a formula).

File names are `<report-id>-<yyyy-MM-dd-HHmm>.<ext>` in the run's time zone (`<report-id>-<dataset|block>-…` for one part).
Links are absolute: `publicBaseUrl` when set, else the origin of the request that made them (the API, `reports export` in the
terminal, the MCP tool), read like the server's other absolute URLs (`Host`, and `X-Forwarded-*` only behind a trusted proxy,
`trustProxy`). Downloads answer `Content-Disposition: attachment` with `filename` and `filename*`. A signed link
(`base64url(runId.format.expiry).hmac`, HMAC-SHA256 with `linkSecret`, at most `runRetentionDays`) serves a stored file
without sign-in: `POST /{id}/runs/{runId}/link { format, expiresInHours? }`.

## Schedules and delivery

A schedule is `{ name, cron (5 fields), timeZone, params, formats, delivery, enabled }`. Each enabled schedule is a job of
the jobs plugin, `reports:schedule:<id>` (group `reports`, tags `reports`, `report:<id>`, overlap skip); without the jobs
plugin the schedule routes answer 409 `jobs_unavailable`. A scheduled run resolves presets (`last-7-days`, ...) when it runs,
in the schedule's time zone, keeps its rows, makes each format's file and delivers:

- `{ kind: 'hook' }`: the host's `delivery.deliver(run, files, schedule)` (`ICliReportDelivery`: files carry bytes and a signed link);
- `{ kind: 'messaging', channel, to: [address | 'user:<id>'], attach }`: the messaging plugin sends the template
  `reports.run.delivered` (defaults for email and chat; an admin's template wins): subject `{{ report.title }} — {{ run.date }}`,
  the stats, the files. With `attach` and a provider that supports attachments the files are attached, else the message holds signed links
  (a scheduled delivery has no request, so it needs `publicBaseUrl` for links: without it the files are attached when the provider can, else the message has no links and a warning is logged once);
- `null`: stored only.

The job's cron is evaluated in the schedule's `timeZone` (the jobs plugin's `timeZone` option, across daylight saving changes); the same zone applies to presets, file names and dates.
**Split API and worker**: register the plugin in both processes with the same database; give the API `background: false` so only
the worker (whose jobs plugin has a scheduler) registers jobs and cleans up. A schedule change publishes `reports.schedules.changed`
on the server's event bus, the worker reloads on it and every 5 minutes. What the API cannot do itself goes to the worker: see
[API and worker](#api-and-worker).

## API and worker

A host that keeps Chromium (and the background work) out of its API runs the plugin twice: in the API with `background: false` and
no `reports-pdf`, in a worker with `background: true` and `reports-pdf`. Both use the same reports database, the same jobs plugin
and **the same files directory** (`filesDir`: a shared volume, the worker writes the file and the API serves its link). A process
that cannot do a piece of work hands it to one that can; without the jobs plugin nothing changes. Download links are signed with
`linkSecret`: with a database and no `linkSecret` set, the processes share one stored in the database (`QcliReportSettings`, name
`reports.linkSecret`, created once), so a link signed by the worker opens in the API; set `linkSecret` to choose it yourself.

- **The channel** is a queue in the reports store, not the jobs scheduler (a scheduler only runs the jobs registered in its own
  process): a run in status `queued` that carries its request. Every process with `background: true` and the jobs plugin looks at the
  queue every 5 seconds and takes the runs it can do (the claim is one atomic `UPDATE`, so two workers never run one). A queued
  run nobody takes fails after 10 minutes (`no_worker`), a `running` one of a worker that stopped fails as `interrupted`.
- **Which formats a worker has**: each worker writes a heartbeat row (`QcliReportWorkers`: its exporter formats and the time) at
  start and every minute, and deletes it on shutdown. One younger than 3 minutes is alive. `/capabilities` → `reports.formats`
  (this process) and `reports.queuedFormats` (formats only a live worker has; the API reads them every 30 seconds).
- **Exports**: `GET` or `POST /{id}/export` (and `GET /{id}/runs/{runId}/export`, which reuses the stored run's rows) in a format this
  process lacks and a live worker has answers **202** `{ runId, reportId, status: 'queued', format }`. `GET /runs/{runId}` answers
  `{ runId, reportId, kind, status: 'queued' | 'running' | 'done' | 'failed', format?, queuedAt, error?, file? }`; `done` carries
  `file: { format, name, size, url, expiresAt }` with a signed link that works without signing in. A worker whose file is not in the
  API's `filesDir` ends the run as `failed` with `file_unavailable`. The worker publishes `reports:export-ready` (`runId`,
  `reportId`, `format`, `user`, `name`) or `reports:export-failed` (`error`) to the user who asked. With no live worker that has the
  format the answer stays 400 `format_unavailable` (`... and no worker that can make it is running`).
- **Run now** (`POST /{id}/schedules/{sid}/run-now`) from a process that does not run the background work, or whose schedule has a
  format only a worker makes, answers **202** `{ queued: true, job: 'reports:schedule:<sid>', runId }`; the worker triggers that
  job, which takes the run id, so its history and logs are in the jobs plugin and the run shows in `GET /runs/{runId}`. A schedule
  can use a format only the worker has.
- **Terminal and MCP**: `reports export <id> --format pdf` shows a spinner while the worker works (up to `timeoutSeconds` + 30
  seconds) and prints the link; `reports run-status <runId>` shows a run later. `reports_export` answers `{ status: 'queued', runId }`
  and `reports_run_status` (`reports:read`) follows it.

Builder: `workPoll(ms)` (default 5000, 0: no timer, call `service.processWork()`), `waitPoll(ms)` (default 1000).

## Definition sources

Reports come from `addReport` and from other plugins, and from **definition sources**: configuration, JSON files, a drop-in
directory, a package, an https URL, or a source of your own. A source returns the whole set of definitions on each load; the
plugin validates them like `addReport`, diffs them against the previous load and applies the difference.

```ts
new CliReportsBuilder()
    // configuration: an array, one definition, { definitions: [...] } or an object of definitions by key (a function is read again on every reload)
    .definitionsFromConfig(() => config.reports)
    // files: paths or globs (*, **, ?) relative to baseDir (default the current directory); watched, reloaded 500 ms after a change
    .addDefinitionFiles(['reports/*.json', 'shared/**/*.json'], { baseDir: __dirname })
    // directory: every *.json in it (recursive: true for the sub-directories); the directory must exist
    .addDefinitionDirectory('/etc/myapp/reports', { recursive: true })
    // package: the reports/ folder of an installed package (or of a directory)
    .addPackageDefinitions('@acme/standard-reports')
    // url: https only, refreshed every refreshMinutes (default 15, at least 1); the last good copy is kept in the state directory
    .addDefinitionUrl('https://reports.example.com/defs.json', { refreshMinutes: 30, headers: { Authorization: `Bearer ${token}` } })
    // your own source: load() returns the whole set; watch() is an optional change signal
    .addDefinitionSource({ id: 'crm', title: 'CRM', load: async () => await crm.reportDefinitions(), watch: (onChange) => crm.onChange(onChange) });
```

Every built-in takes `{ id?, title?, mode?, failOnError? }`. Default ids: `configuration`, `files`, `directory`,
`embedded.<package>`, `url.<host>` (a `:` is not allowed in an id); several sources of one kind need distinct ids. The plugin
option `definitionSources: [...]` and the shared service `reports.definitionSources:<id>` (a source, or a function taking
`ICliReports` that returns one) add custom sources from other plugins.

**Content** of a file, a URL answer or a configuration value: one definition (an object), a list (an array), or the export
wrappers `{ "definition": {...} }` and `{ "definitions": [...] }`: the same JSON as `reports definition <id>` and `reports import`.
Files are UTF-8 JSON; a `.json` file that is not a definition is an error, other extensions are ignored.

**Modes.** `code` (default): the source owns its reports: they are `origin: 'code'` with `originSource` (the source id) and
`originDetail` (the file relative to the base directory, the configuration key, the URL without its query); edit and delete
answer 409 `code_report`, *Duplicate* makes an editable copy. A reload replaces changed reports and removes the ones no longer in
the source. `seed`: a definition whose id does not exist yet is imported once as a UI report (`origin: 'ui'`, `originSource` kept
for information); an existing id is never touched, and a deleted seeded report is not created again (the ids seeded per source are
remembered, in the state directory with a database store).

**Faults.** At startup an invalid definition, an unreadable file, a missing path, a source whose `load` throws, or an id two
`code` owners share fails the start with `Reports: source <id>: <file|key|url>: <path>: <message>` (`failOnError: false`, the
default for `url`, logs it and goes on without that source's reports; a `url` source falls back to its last good copy). A source
loads as a whole: its first fault fails that load. On a reload the previous set of the source stays, the error is logged once per
distinct message, shown in `GET /definition-sources` and as an attention item `reports.source:<id>` (cleared by the next good
load), and published as the event `reports:source-error` (`{ source, message }`).

**URL limits** (the same as `reports import --url`): https only; no `localhost`, `.local`, `.internal` or private, loopback,
link-local or unique-local address, and every address the name resolves to is checked (the connection is pinned to a checked
one); no redirects; 15 seconds; 1 MB.

**Settings** (store installs; code options of the same names are the defaults), rebuilt live without a restart:
`definitionFiles` (patterns), `definitionDirectory`, `definitionUrls`, `definitionUrlToken` (secret, sent as
`Authorization: Bearer` to those URLs) and `definitionMode` (`code` | `seed`, for these sources). Relative paths are relative to
the server's data directory. Their source ids are `settings.files`, `settings.directory` and `settings.url.<host>`.

**API, terminal, MCP.** `GET /definition-sources` (`reports:admin`) lists `[{ id, title, kind, mode, reports, lastLoadedAt, error? }]`
(`code` and `plugins` included); `POST /definition-sources/{id}/reload` loads one now (404 unknown, 409 `not_reloadable` for
`code`/`plugins`, 422 `source_error` when the load fails and the previous reports stay). `GET /` takes `origin=` with `code`,
`ui` or a source id; items and `GET /{id}` carry `originSource`, `originTitle` (the source title, or its id; readable without `reports:admin`) and `originDetail`. Terminal: `reports origins [--json]` and
`reports origins reload <id>`. MCP: `reports_origins` (read-only, `reports:admin`).

## Other plugins' reports

`context.provide('reports', service)` shares `ICliReports` (`add`, `addDataSource`, `addDataProvider`, `addExporter`, `run`). A plugin that loads
**after** reports (order above 70) calls it from its `createPlugin`. A plugin that loads **before** it shares a function under
`reports.definitions:<id>` (`context.services.set('reports.definitions:jobs', (reports) => { ... })`); reports calls it once when it
loads. The jobs ("Runs by outcome per day", "Failed runs by job"), audit ("Actions per user and day") and users ("Sign-ups per week")
plugins ship reports this way.

## Terminal and MCP

**Reading**: `reports list|show|run|export|runs|schedules <id>`: `reports run <id> --param range=last-30-days --tz Europe/Chisinau`
shows stats, tables and charts through output v2; `reports export <id> --format csv --dataset daily` answers a signed link to the
file (output v2 has no file block, so the web terminal opens the link).

**Creating and editing** (`reports:write`, the same validation and source rights as the API). Every step is an output v2 prompt
with a flag of the same name: the web terminal runs a wizard, a script, job or MCP client passes the flags, and a missing required
value without prompts is a usage error naming the flag. A definition error prints `path: message`.

| Command | What it does |
|---|---|
| `reports create` | The wizard: id, title, category (select), description, `requiredPermission` (a select from the server's permission catalog; a value outside it only through `--required-permission`), parameters, datasets, blocks, summary and confirm (`--yes`) |
| `reports edit <id>` | A menu: details, parameters, datasets, blocks, layout (width, order); saved once |
| `reports set <id> --title --category --description --icon --required-permission` | Details |
| `reports params add <id> --param-def key:type[:default]` / `rm <id> <key>` | Parameters (`key*` is required; `--param-options key=a,b=Label` for enum and multiEnum) |
| `reports datasets add\|edit\|rm <id> [<dataset>]` | Datasets (flags below) |
| `reports blocks add\|edit\|rm\|move <id> [<block>]` | Blocks (flags below); `move` takes `--to <position>`, `--before <block>` or `--after <block>` |
| `reports import --json '<definition>'` / `--url <https url>` / `--file <path>` (`--overwrite`) | Imports a definition (`--url`: https only, no private hosts; `--file`: read through the server's file storage, refused when the server has none) |
| `reports definition <id>` / `duplicate <id> [--id] [--title]` / `rm <id>` (confirm, `--yes`) / `preview <id> [--param k=v] [--tz]` | Print the JSON, copy, delete, run the current definition without storing the run |
| `reports schedules add <id>` | Wizard: cron (preset select), time zone (select), parameters, formats (multiselect), delivery channel and recipients, `--attach`; flags `--name --cron --tz --param k=v --formats --channel email\|sms\|push\|chat\|none --to --attach --disabled` |
| `reports schedules rm\|enable\|disable\|run <schedule-id>` | Manage a schedule (`rm` confirms, `--yes`) |
| `reports schedule run <report-id> <schedule-id>` | The same run-now as `reports schedules run <schedule-id>` (the report is named too) |

Dataset flags (`--dataset <id>` starts a dataset; the flags after it belong to it, repeat for more; flags before the first
`--dataset` make one dataset): `--provider --source`, then `--query` / `--query-file <path>` (read through the server's file
storage, refused when the host has none) or the visual builder `--table <schema.table> --column column[:aggregate|bucket][:name]`
(repeat) `--where "column op value|@param"` (repeat) `--order column[:desc] --limit N`, and `--map queryParam=reportParam`.
`--no-preview` skips the first 10 rows shown after each dataset. Block flags (`--block <id>` starts a block): `--type
stat|table|chart|text --on <dataset>`, chart `--kind --x --y column[:aggregate] --split --bucket --format --stacked --horizontal
--percent`, stat `--value --aggregate --label --format --compare`, table `--columns --sort`, text `--markdown`, and
`--block-title --width`. Without `--block`, blocks are suggested from the datasets (a stat for a single value, a line or bar
chart for a date or category with a number, a table each): accepted as they are without prompts, accepted, edited, replaced or
skipped one by one in a terminal; `--no-blocks` adds none.

```
reports create --id sales --title Sales --param-def range*:dateRange:last-30-days --provider data-explorer --source main \
  --table orders --column created_at:day:day --column total:sum:revenue --where "created_at inRange @range" --yes
```

**MCP** (`/api/qcli/mcp`). Read-only tools: `reports_list`, `reports_get` (`reports:read`), `reports_run` (summary and the first
50 rows per dataset), `reports_export` (a signed link, or `{ status: 'queued', runId }` when a worker makes the format) (`reports:run`), `reports_run_status` (`reports:read`), `reports_providers`, `reports_sources`
(optional `provider`), `reports_schema` (`provider`, `source`) (`reports:write`, as the API). Not offered in read-only mode:
`reports_create` (`definition`), `reports_update` (`id`, `definition` with its `version`), `reports_delete`, `reports_preview`
(`definition`, `params`, `timeZone`, `maxRows`), `reports_compile` (`provider`, `source`, `model`) (`reports:write`) and
`reports_schedule_create|update|delete` (`reports:schedule`). A failed call is an error result with the message (prefixed by the
`path` of a definition error) and, as structured content, `{ error, code, path?, ... }`, so an AI client can fix its definition.

## Console page

The Console's Reports page (`@qodalis/console-module-reports`, group `insights`) is copied into the package by `npm run copy-console`.
The plugin serves its module files at `/qcli/reports` (same origin, no token) and the Console loads the page from there: people open
it from the Console's navigation (`/qcli/admin`, page `/qcli/admin/x/reports`). A server without the build has no page.
