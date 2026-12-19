# @qodalis/cli-server-plugin-reports

Reports for the Qodalis CLI server: define a report once (datasets from the data explorer, the visual query builder or
code, parameters, stats, tables and charts), view it in the Qodalis Console, export it (CSV, JSON, HTML, SVG; XLSX and
PDF with the `reports-xlsx` and `reports-pdf` store plugins) and send it on a schedule. The contract shared with the
Python and .NET servers is `web-cli/docs/superpowers/specs/2026-12-19-reports-plugin-design.md`.

```bash
npm install @qodalis/cli-server-plugin-reports
```

> **Status: the engine.** This package so far holds the pure logic, with no HTTP, storage or plugin entry (those come
> next): definition validation, parameter resolution, the visual query compiler, the run engine, chart data, the SVG
> renderer and the exporters. The plugin entry, routes, storage, schedules, commands and MCP tools complete this README.

## The engine

```ts
import { validateDefinition, runReport, compileQuery, computeChartData, renderChartSvg, htmlExporter, csvExporter } from '@qodalis/cli-server-plugin-reports';

const definition = validateDefinition({ id: 'sales', title: 'Sales', parameters: [...], datasets: [...], blocks: [...] });

const run = await runReport({
    definition,
    params: { range: 'last-30-days' },
    timeZone: 'Europe/Chisinau',
    trigger: 'manual',
    maxRows: 50_000,
    timeoutMs: 60_000,
    // the engine knows no data source: the host runs the dataset (data explorer, a code handler, ...)
    executeDataset: async (dataset, boundParams, signal) => ({ columns: ['day', 'amount'], rows: await query(dataset, boundParams, signal) }),
});

const html = await htmlExporter.export(run, definition, {});
```

| Module | What it does |
|---|---|
| `model.ts` | Every type of the contract, `ICliReports`, `IReportExporter`, `ReportError` (`status`, `code`, `message`, `extra`) |
| `validation.ts` | `validateDefinition` (`invalid_definition` with a `path`), `resolveParams` (types, required, min/max, enums, dateRange presets in the run's time zone) |
| `query-builder.ts` | `compileQuery(model, dialect, schema, values)`: SQL and `@p0…` parameters for postgres, mssql, mysql, sqlite |
| `run-engine.ts` | `runReport`: parameters, datasets (4 at a time), column inference, stats with previous period and sparklines, texts, charts, the overall timeout |
| `chart-data.ts` | `computeChartData`: bucketing in the time zone, aggregation, split, top-N and Other, percent, donut total, combo |
| `svg.ts`, `scale.ts` | `renderChartSvg` (line, area, bar, donut, scatter, combo), `niceScale` (the Console kit's rules) |
| `exporters/` | `csv` (single or zip), `json`, `html` (self-contained, no external URL), `svg` |

The compiled SQL, chart data, presets, CSV text and axis scales are pinned by shared vectors
(`test/fixtures/2026-12-19-reports-vectors.json`) that every server runs.
