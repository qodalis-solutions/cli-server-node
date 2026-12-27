import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { copyQuery } from './store';
import type { SavedQuery } from './store';
import { MemorySavedQueryStore } from './memory-store';

/** The file's content: a format number and the queries. */
interface SavedQueryFile {
    format: 1;
    items: SavedQuery[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A record from the file in the current shape, or undefined when it is not one (a damaged entry is dropped). */
function recordOf(v: unknown): SavedQuery | undefined {
    if (!isRecord(v)) return undefined;
    const { id, name, query, language, ownerId, createdAt, updatedAt, version } = v;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof query !== 'string' || typeof language !== 'string' || typeof ownerId !== 'string') return undefined;
    if (typeof createdAt !== 'string' || typeof updatedAt !== 'string' || typeof version !== 'number') return undefined;
    return {
        id,
        name,
        description: typeof v.description === 'string' ? v.description : '',
        source: typeof v.source === 'string' ? v.source : null,
        language,
        query,
        ...(isRecord(v.parameters) ? { parameters: v.parameters } : {}),
        shared: v.shared === true,
        ownerId,
        ownerName: typeof v.ownerName === 'string' ? v.ownerName : '',
        createdAt,
        updatedAt,
        version,
    };
}

export interface JsonSavedQueryStoreOptions {
    /** The file (one server owns it). */
    file: string;
    /** Told once when the file was corrupt and has been moved aside. */
    warn?: (message: string) => void;
}

/**
 * Keeps saved queries in memory and in one JSON file, rewritten as a whole through a temp file and a rename after each
 * change (writes are serialised). A missing file is an empty store; a corrupt one is renamed to
 * `saved-queries.corrupt-<timestamp>.json` and the store starts empty. One server process owns the file.
 */
export class JsonSavedQueryStore extends MemorySavedQueryStore {
    override readonly kind = 'json' as const;
    private readonly file: string;
    private writes: Promise<void> = Promise.resolve();

    constructor(options: JsonSavedQueryStoreOptions) {
        super();
        this.file = options.file;
        this.load(options.warn);
        this.ready = Promise.resolve();
    }

    private load(warn?: (message: string) => void): void {
        if (!existsSync(this.file)) return;
        try {
            const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
            const list = isRecord(parsed) ? parsed.items : undefined;
            if (!Array.isArray(list)) throw new Error('no items list');
            for (const entry of list) {
                const record = recordOf(entry);
                if (record) this.items.set(record.id, record);
            }
        } catch (err) {
            this.items.clear();
            const moved = join(dirname(this.file), `saved-queries.corrupt-${Date.now()}.json`);
            try {
                renameSync(this.file, moved);
                warn?.(`saved queries: ${this.file} is not readable (${err instanceof Error ? err.message : String(err)}); moved to ${moved}, starting empty`);
            } catch (moveErr) {
                warn?.(`saved queries: ${this.file} is not readable and could not be moved aside (${moveErr instanceof Error ? moveErr.message : String(moveErr)}); starting empty`);
            }
        }
    }

    protected override persist(): Promise<void> {
        const run = this.writes.then(() => {
            const content: SavedQueryFile = { format: 1, items: [...this.items.values()].map(copyQuery) };
            mkdirSync(dirname(this.file), { recursive: true });
            const temp = `${this.file}.${process.pid}.tmp`;
            writeFileSync(temp, JSON.stringify(content, null, 2), { mode: 0o600 });
            renameSync(temp, this.file);
        });
        this.writes = run.catch(() => undefined);
        return run;
    }
}
