import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { MemoryJobDefinitionStore, type JobDefinitionRecord, type JobDefinitionVersionRecord } from './store';

/**
 * Definitions in a JSON file (`<dataDir>/jobs/definitions.json`): loaded once, written after every change through a temp
 * file and a rename (the file is never half written). Revisions are checked in memory, so one server instance owns the file.
 */
export class JsonJobDefinitionStore extends MemoryJobDefinitionStore {
    override readonly kind = 'json' as const;
    readonly file: string;
    private readonly _ready: Promise<void>;
    private writing: Promise<unknown> = Promise.resolve();

    constructor(dataDir: string) {
        super();
        this.file = join(dataDir, 'jobs', 'definitions.json');
        this._ready = this.load();
        this._ready.catch(() => undefined);
    }

    override ready(): Promise<void> {
        return this._ready;
    }

    private async load(): Promise<void> {
        let text: string;
        try {
            text = await fs.readFile(this.file, 'utf8');
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw err;
        }
        let parsed: { definitions?: JobDefinitionRecord[]; versions?: JobDefinitionVersionRecord[] };
        try {
            parsed = JSON.parse(text);
        } catch (err) {
            throw new Error(`${this.file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        for (const record of parsed.definitions ?? []) this.records.set(record.name, record);
        for (const version of parsed.versions ?? []) this.versions.set(version.name, [...(this.versions.get(version.name) ?? []), version]);
    }

    protected override changed(): Promise<void> {
        const body = JSON.stringify({ definitions: [...this.records.values()], versions: [...this.versions.values()].flat() }, null, 2);
        const run = this.writing.then(async () => {
            await fs.mkdir(dirname(this.file), { recursive: true });
            const temp = `${this.file}.${process.pid}.tmp`;
            await fs.writeFile(temp, body);
            await fs.rename(temp, this.file);
        });
        this.writing = run.catch(() => undefined);
        return run;
    }
}
