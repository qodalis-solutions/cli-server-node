import { existsSync, readFileSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import { randomBytes } from 'crypto';
import { join } from 'path';
import type { IQdPluginSetupAnswers, QdPluginSetupAnswer } from '@qodalis/server-abstractions';
import { createLogger } from '../utils/logger';

/** The file of the kept answers, in the server plugins folder. */
export const QD_SETUP_ANSWERS_FILE = 'setup-answers.json';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isAnswer(v: unknown): v is QdPluginSetupAnswer {
    if (!isObject(v)) return false;
    if ('secret' in v) return typeof v.secret === 'string' && v.secret !== '';
    if ('secretRef' in v) return typeof v.secretRef === 'string' && v.secretRef !== '';
    return 'value' in v;
}

/**
 * The answers of the setup wizard kept for server plugins that have not loaded yet, in
 * `<dataDir>/server-plugins/setup-answers.json` (mode 0600, written atomically), by plugin id, each under its manifest
 * key. A secret typed as a value is never in the file: it holds the name of the vault secret `setup:<id>:<key>`.
 */
export class QdSetupAnswers implements IQdPluginSetupAnswers {
    private queue: Promise<unknown> = Promise.resolve();
    private readonly logger = createLogger('SetupAnswers');

    constructor(private readonly dir: string) {}

    get file(): string {
        return join(this.dir, QD_SETUP_ANSWERS_FILE);
    }

    private read(): Record<string, Record<string, QdPluginSetupAnswer>> {
        if (!existsSync(this.file)) return {};
        let plugins: unknown;
        try {
            plugins = (JSON.parse(readFileSync(this.file, 'utf8')) as { plugins?: unknown }).plugins;
        } catch (err) {
            this.logger.warn(`${this.file} is not readable JSON: ${(err as Error).message}`);
            return {};
        }
        const out: Record<string, Record<string, QdPluginSetupAnswer>> = {};
        if (!isObject(plugins)) return out;
        for (const [plugin, answers] of Object.entries(plugins)) {
            if (!isObject(answers)) continue;
            const kept: Record<string, QdPluginSetupAnswer> = {};
            for (const [key, answer] of Object.entries(answers)) if (isAnswer(answer)) kept[key] = answer;
            if (Object.keys(kept).length > 0) out[plugin] = kept;
        }
        return out;
    }

    private async write(plugins: Record<string, Record<string, QdPluginSetupAnswer>>): Promise<void> {
        if (Object.keys(plugins).length === 0) {
            await rm(this.file, { force: true });
            return;
        }
        await mkdir(this.dir, { recursive: true });
        const temp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            await writeFile(temp, JSON.stringify({ plugins }, null, 2) + '\n', { mode: 0o600 });
            await rename(temp, this.file);
        } catch (err) {
            await rm(temp, { force: true });
            throw err;
        }
    }

    private change(fn: (plugins: Record<string, Record<string, QdPluginSetupAnswer>>) => void): Promise<void> {
        const run = this.queue.then(async () => {
            const plugins = this.read();
            fn(plugins);
            await this.write(plugins);
        });
        this.queue = run.catch(() => undefined);
        return run;
    }

    get(plugin: string): Record<string, QdPluginSetupAnswer> {
        return { ...(this.read()[plugin] ?? {}) };
    }

    /** The plugins that have kept answers. */
    plugins(): string[] {
        return Object.keys(this.read());
    }

    put(plugin: string, answers: Record<string, QdPluginSetupAnswer | null>): Promise<void> {
        return this.change((plugins) => {
            const kept = { ...(plugins[plugin] ?? {}) };
            for (const [key, answer] of Object.entries(answers)) {
                if (answer === null) delete kept[key];
                else kept[key] = answer;
            }
            if (Object.keys(kept).length > 0) plugins[plugin] = kept;
            else delete plugins[plugin];
        });
    }

    delete(plugin: string): Promise<void> {
        return this.change((plugins) => {
            delete plugins[plugin];
        });
    }
}
