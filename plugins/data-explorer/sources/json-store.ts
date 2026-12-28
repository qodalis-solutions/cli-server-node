import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CliPluginLogger, DataExplorerSourceRecord, DataExplorerSourceStore } from '@qodalis/cli-server-abstractions';
import { checkSourceVersion, storedSourceOf } from './store';

/**
 * Source records in a JSON file `{ "format": 1, "items": [...] }`: read once, rewritten on every change (temporary file, then rename, mode 0600).
 * A file that does not parse is moved to `<file>.corrupt-<time>` and the store starts empty. One server process owns the file.
 */
export class JsonFileDataExplorerSourceStore implements DataExplorerSourceStore {
    readonly shared = false;
    private items?: Map<string, DataExplorerSourceRecord>;

    constructor(
        readonly file: string,
        private readonly logger?: CliPluginLogger,
    ) {}

    private read(): Map<string, DataExplorerSourceRecord> {
        if (this.items) return this.items;
        const items = new Map<string, DataExplorerSourceRecord>();
        if (fs.existsSync(this.file)) {
            const text = fs.readFileSync(this.file, 'utf8');
            try {
                const parsed = (text.trim() ? JSON.parse(text) : {}) as { items?: unknown };
                if (!parsed || typeof parsed !== 'object' || (parsed.items !== undefined && !Array.isArray(parsed.items))) throw new Error('not a sources file');
                for (const item of (parsed.items ?? []) as unknown[]) {
                    const record = storedSourceOf(item);
                    if (record) items.set(record.name, record);
                }
            } catch (err) {
                const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.renameSync(this.file, aside);
                items.clear();
                this.logger?.warn(`data explorer sources file ${this.file} is corrupt (${(err as Error).message}); moved to ${path.basename(aside)}, starting empty`);
            }
        }
        this.items = items;
        return items;
    }

    private save(items: Map<string, DataExplorerSourceRecord>): void {
        fs.mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ format: 1, items: [...items.values()] }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, this.file);
        this.items = items;
    }

    async list(): Promise<DataExplorerSourceRecord[]> {
        return [...this.read().values()].map((r) => structuredClone(r));
    }

    async get(name: string): Promise<DataExplorerSourceRecord | undefined> {
        const r = this.read().get(name);
        return r ? structuredClone(r) : undefined;
    }

    async put(record: DataExplorerSourceRecord, expectedVersion?: number): Promise<void> {
        const items = this.read();
        checkSourceVersion(record.name, items.get(record.name), expectedVersion);
        const next = new Map(items);
        next.set(record.name, structuredClone(record));
        this.save(next);
    }

    async delete(name: string): Promise<boolean> {
        const items = this.read();
        if (!items.has(name)) return false;
        const next = new Map(items);
        next.delete(name);
        this.save(next);
        return true;
    }
}
