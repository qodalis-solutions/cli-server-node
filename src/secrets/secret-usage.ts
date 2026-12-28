import * as fs from 'node:fs';
import * as path from 'node:path';

/** How long use is kept (days). */
export const SECRET_USAGE_DAYS = 90;
const DAY_MS = 86_400_000;
const FLUSH_MS = 60_000;

/** One consumer's use of one secret. */
export interface SecretUsageRow {
    consumer: string;
    firstUsedAt: string;
    lastUsedAt: string;
    /** Uses in the kept days. */
    count: number;
    /** Uses per day (`YYYY-MM-DD`, UTC). */
    days: Record<string, number>;
}

interface Entry {
    firstUsedAt: string;
    lastUsedAt: string;
    days: Record<string, number>;
}

export interface SecretUsageOptions {
    /** The file the counters are flushed to (`<dataDir>/secrets-usage.json`); `false` keeps them in memory. */
    file: string | false;
    now?: () => number;
}

/**
 * Counts the run-time use of secrets per secret and consumer (`plugin:<id>`, `flow:<name>`, `setting:...`, `connection:<name>`):
 * the first and last use and a count per day, 90 days, in memory and flushed every minute and at stop. It never holds a value.
 */
export class SecretUsageStore {
    private readonly data = new Map<string, Map<string, Entry>>();
    private dirty = false;
    private timer?: NodeJS.Timeout;

    constructor(private readonly options: SecretUsageOptions) {}

    private now(): number {
        return this.options.now?.() ?? Date.now();
    }

    /** Reads the file (a missing or damaged one is an empty start) and starts the minute flush. */
    load(): void {
        const file = this.options.file;
        if (file && fs.existsSync(file)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { items?: Record<string, Record<string, Entry>> };
                for (const [name, consumers] of Object.entries(parsed.items ?? {})) {
                    const map = new Map<string, Entry>();
                    for (const [consumer, entry] of Object.entries(consumers)) if (entry && typeof entry.lastUsedAt === 'string' && entry.days) map.set(consumer, entry);
                    if (map.size) this.data.set(name, map);
                }
            } catch {
                // A damaged file is the start of new counters
            }
        }
        if (file && !this.timer) {
            this.timer = setInterval(() => this.flush(), FLUSH_MS);
            this.timer.unref?.();
        }
    }

    record(name: string, consumer: string): void {
        const now = this.now();
        const iso = new Date(now).toISOString();
        const day = iso.slice(0, 10);
        let consumers = this.data.get(name);
        if (!consumers) this.data.set(name, (consumers = new Map()));
        let entry = consumers.get(consumer);
        if (!entry) consumers.set(consumer, (entry = { firstUsedAt: iso, lastUsedAt: iso, days: {} }));
        entry.lastUsedAt = iso;
        entry.days[day] = (entry.days[day] ?? 0) + 1;
        this.dirty = true;
    }

    /** The consumers of a secret in the kept days, the days older than that dropped, the most recent first. */
    consumers(name: string): SecretUsageRow[] {
        const cutoff = new Date(this.now() - SECRET_USAGE_DAYS * DAY_MS).toISOString().slice(0, 10);
        const rows: SecretUsageRow[] = [];
        for (const [consumer, entry] of this.data.get(name) ?? []) {
            const days = Object.fromEntries(Object.entries(entry.days).filter(([day]) => day > cutoff));
            const count = Object.values(days).reduce((a, b) => a + b, 0);
            if (count > 0) rows.push({ consumer, firstUsedAt: entry.firstUsedAt, lastUsedAt: entry.lastUsedAt, count, days });
        }
        return rows.sort((a, b) => (a.lastUsedAt < b.lastUsedAt ? 1 : a.lastUsedAt > b.lastUsedAt ? -1 : a.consumer < b.consumer ? -1 : 1));
    }

    lastUsedAt(name: string): string | undefined {
        const rows = this.consumers(name);
        return rows.length ? rows[0].lastUsedAt : undefined;
    }

    /** The counters of a renamed secret move with it. */
    rename(from: string, to: string): void {
        const entry = this.data.get(from);
        if (!entry) return;
        this.data.delete(from);
        this.data.set(to, entry);
        this.dirty = true;
    }

    forget(name: string): void {
        if (this.data.delete(name)) this.dirty = true;
    }

    /** Writes the counters (older days dropped) when something changed. */
    flush(): void {
        const file = this.options.file;
        if (!file || !this.dirty) return;
        const items: Record<string, Record<string, Entry>> = {};
        for (const name of this.data.keys()) {
            const rows = this.consumers(name);
            if (!rows.length) continue;
            items[name] = Object.fromEntries(rows.map((r) => [r.consumer, { firstUsedAt: r.firstUsedAt, lastUsedAt: r.lastUsedAt, days: r.days }]));
        }
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ format: 1, items }), { mode: 0o600 });
            fs.renameSync(tmp, file);
            this.dirty = false;
        } catch {
            // The next flush tries again
        }
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.flush();
    }
}
