# @qodalis/cli-server-plugin-reports-pdf

PDF (`pdf`) and PNG (`png`) export for the [reports plugin](../reports/README.md) of the Qodalis CLI server, through headless
Chromium ([playwright-core](https://playwright.dev)).

```bash
npm install @qodalis/cli-server-plugin-reports @qodalis/cli-server-plugin-reports-pdf
```

```ts
import { pdfPluginEntry } from '@qodalis/cli-server-plugin-reports-pdf';
builder.addPlugin(reportsEntry).addPlugin(pdfPluginEntry); // after reports (order 71)
```

- **`pdf`**: the reports plugin's HTML export printed by Chromium: page size and orientation, backgrounds, a header with the
  report title, a footer with the run time and `Page x of y`. `pageSize=` and `landscape=` on a download override the settings.
- **`png`**: one chart block (`block=`; optional when the report has one chart), the chart's SVG screenshotted at 2x
  (an 800 x 420 chart is a 1600 x 840 image).

## Settings

| Key | Default | Meaning |
|---|---|---|
| `chromiumPath` | `""` | The Chromium or Chrome executable; empty: Playwright's managed Chromium |
| `pageSize` | `A4` | `A4`, `Letter`, `A3` or `Legal` |
| `landscape` | `false` | Landscape instead of portrait |
| `maxConcurrent` | `2` | Pages rendered at once (1-8); other exports wait for a free slot |

Settings are read on every export (a changed `chromiumPath` starts a new browser with the next one).

## Installing Chromium

The package does **not** download a browser (no `postinstall`). Install one of:

```bash
# Playwright's managed Chromium (the cache of the user that runs the server)
npx playwright-core install chromium
# Docker / a slim Linux image: also the system libraries Chromium needs
npx playwright-core install --with-deps chromium
# or the distribution's package, then set the chromiumPath setting to its executable
apt-get install -y chromium        # /usr/bin/chromium
```

Without a browser (or with a wrong `chromiumPath`) an export answers `400` with code `format_unavailable` and a message
that says how to install one; the rest of the server is not affected.

## How it runs

One browser per process, launched with the first export and reused (relaunched if it crashes), closed on server shutdown.
Each export opens a page in a fresh context with **JavaScript disabled and every network request blocked** (the report HTML is
self-contained), prints or screenshots it, and closes it. At most `maxConcurrent` pages are open at once.
