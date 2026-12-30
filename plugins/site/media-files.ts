import { promises as fs } from 'fs';
import { join } from 'path';

/** Where the bytes of uploads are kept (the store keeps their records): one file per media id. */
export interface MediaFiles {
    put(id: string, bytes: Buffer): Promise<void>;
    get(id: string): Promise<Buffer | undefined>;
    delete(id: string): Promise<void>;
}

/** The in-memory store's files (lost on a restart). */
export class MemoryMediaFiles implements MediaFiles {
    private readonly files = new Map<string, Buffer>();
    async put(id: string, bytes: Buffer) {
        this.files.set(id, Buffer.from(bytes));
    }
    async get(id: string) {
        const f = this.files.get(id);
        return f ? Buffer.from(f) : undefined;
    }
    async delete(id: string) {
        this.files.delete(id);
    }
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Files on local disk under `dir`, one per media id, as the reports plugin keeps its export files. */
export class DiskMediaFiles implements MediaFiles {
    constructor(readonly dir: string) {}
    async put(id: string, bytes: Buffer) {
        if (!SAFE_ID.test(id)) throw new Error('unsafe media id');
        await fs.mkdir(this.dir, { recursive: true });
        await fs.writeFile(join(this.dir, id), bytes);
    }
    async get(id: string) {
        if (!SAFE_ID.test(id)) return undefined;
        try {
            return await fs.readFile(join(this.dir, id));
        } catch {
            return undefined;
        }
    }
    async delete(id: string) {
        if (SAFE_ID.test(id)) await fs.rm(join(this.dir, id), { force: true });
    }
}
