/**
 * One headless Chromium per process (launched lazily, reused, closed on shutdown) and a small semaphore that limits the
 * pages open at once. The browser comes from the `chromiumPath` setting, else from Playwright's managed Chromium.
 */
import fs from 'fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { ReportError } from '@qodalis/cli-server-plugin-reports';

export interface PdfSettings {
    chromiumPath: string;
    pageSize: 'A4' | 'Letter' | 'A3' | 'Legal';
    landscape: boolean;
    maxConcurrent: number;
}

export const PAGE_SIZES = ['A4', 'Letter', 'A3', 'Legal'] as const;

export const DEFAULT_SETTINGS: PdfSettings = { chromiumPath: '', pageSize: 'A4', landscape: false, maxConcurrent: 2 };

export const INSTALL_HELP =
    'install Chromium with "npx playwright-core install chromium" (in Docker: "npx playwright-core install --with-deps chromium", or install the distribution\'s chromium package and set the chromiumPath setting)';

function unavailable(reason: string): ReportError {
    return ReportError.of('format_unavailable', `PDF and PNG export need a Chromium browser, which could not be started (${reason}): ${INSTALL_HELP}`);
}

/** The shared browser of the plugin. */
export class BrowserPool {
    private browser?: Promise<Browser>;
    private launchedWith?: string;
    private active = 0;
    private readonly waiting: (() => void)[] = [];
    private closed = false;

    constructor(private readonly settings: () => PdfSettings) {}

    private launch(path: string): Promise<Browser> {
        if (path && !fs.existsSync(path)) return Promise.reject(unavailable(`chromiumPath "${path}" does not exist`));
        const promise = chromium
            .launch({ ...(path ? { executablePath: path } : {}), headless: true, args: ['--disable-dev-shm-usage'] })
            .then(
                (browser) => {
                    browser.on('disconnected', () => {
                        // A crashed or killed browser is launched again by the next export
                        if (this.browser === promise) this.browser = undefined;
                    });
                    return browser;
                },
                (e: unknown) => {
                    if (this.browser === promise) this.browser = undefined;
                    throw unavailable(String((e as Error)?.message ?? e).split('\n')[0]);
                },
            );
        return promise;
    }

    private async getBrowser(): Promise<Browser> {
        if (this.closed) throw ReportError.of('format_unavailable', 'the reports PDF plugin is shut down');
        const path = this.settings().chromiumPath.trim();
        if (this.browser && this.launchedWith !== path) {
            // The setting changed: the next browser is the new one, the old one closes when its pages are done
            const old = this.browser;
            this.browser = undefined;
            old.then((b) => b.close()).catch(() => undefined);
        }
        if (!this.browser) {
            this.launchedWith = path;
            this.browser = this.launch(path);
        }
        return this.browser;
    }

    private async acquire(): Promise<void> {
        while (this.active >= Math.max(1, this.settings().maxConcurrent)) await new Promise<void>((resolve) => this.waiting.push(resolve));
        this.active++;
    }

    private release(): void {
        this.active--;
        this.waiting.shift()?.();
    }

    /**
     * Runs `work` on a new page of a context with JavaScript off and every network request blocked (the report HTML is
     * self-contained), then closes the page. At most `maxConcurrent` pages are open at once.
     */
    async withPage<T>(work: (page: Page) => Promise<T>, viewport?: { width: number; height: number }, deviceScaleFactor = 1): Promise<T> {
        await this.acquire();
        let context: BrowserContext | undefined;
        try {
            const browser = await this.getBrowser();
            context = await browser.newContext({ javaScriptEnabled: false, offline: false, ...(viewport ? { viewport } : {}), deviceScaleFactor });
            await context.route('**/*', (route) => route.abort('blockedbyclient'));
            const page = await context.newPage();
            try {
                return await work(page);
            } finally {
                await page.close().catch(() => undefined);
            }
        } finally {
            await context?.close().catch(() => undefined);
            this.release();
        }
    }

    /** Closes the browser (on shutdown); a later export fails with `format_unavailable`. */
    async close(): Promise<void> {
        this.closed = true;
        const browser = this.browser;
        this.browser = undefined;
        if (browser) await browser.then((b) => b.close()).catch(() => undefined);
    }
}
