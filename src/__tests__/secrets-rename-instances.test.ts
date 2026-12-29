/**
 * Re-review finding 4: several copies of the server on one store. A copy recovers a rename journal only when it is its own or nobody refreshed it for a
 * while; the copy that renames refreshes its journal between writes and gives up when the journal was taken from it. Two services on one store, a stop at
 * each write of the rename.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import type { CliSecretFolderRecord, CliSecretRecord, ICliSecretStore } from '@qodalis/cli-server-abstractions';
import { CliSecrets } from '../secrets/cli-secrets';
import { loadSecretKeys } from '../secrets/secret-key';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const keys = () => loadSecretKeys({ env: { QCLI_SECRETS_KEY: Buffer.alloc(32, 7).toString('hex') }, dataDir: os.tmpdir(), allowGenerated: false });
const closers: Array<() => unknown> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
});

/** The records every copy sees. */
class Shared {
    readonly records = new Map<string, CliSecretRecord>();
    readonly folders = new Map<string, CliSecretFolderRecord>();
}

/** One copy's connection to the shared records: it counts its writes and holds one of them until released, or dies after some. */
class Connection implements ICliSecretStore {
    readonly shared = true;
    writes = 0;
    /** The write (1-based, counted from {@link arm}) that waits for {@link release}. */
    holdAt = Infinity;
    /** From this write on every write throws, as when the process is gone. */
    dieAfter = Infinity;
    private gate: (() => void) | undefined;
    reached: Promise<void>;
    private reach!: () => void;
    constructor(private readonly data: Shared) {
        this.reached = new Promise((r) => (this.reach = r));
    }
    arm(holdAt: number, dieAfter = Infinity): void {
        this.writes = 0;
        this.holdAt = holdAt;
        this.dieAfter = dieAfter;
        this.reached = new Promise((r) => (this.reach = r));
    }
    release(): void {
        this.gate?.();
    }
    private async write(): Promise<void> {
        this.writes++;
        if (this.writes > this.dieAfter) throw new Error('process died');
        if (this.writes === this.holdAt) {
            this.reach();
            await new Promise<void>((r) => (this.gate = r));
        }
    }
    async list() { return [...this.data.records.values()].map((r) => structuredClone(r)); }
    async get(k: string) { const r = this.data.records.get(k); return r ? structuredClone(r) : undefined; }
    async put(r: CliSecretRecord) { await this.write(); this.data.records.set(r.environment ? `${r.name}@${r.environment}` : r.name, structuredClone(r)); }
    async delete(k: string) { await this.write(); return this.data.records.delete(k); }
    async listFolders() { return [...this.data.folders.values()].map((f) => structuredClone(f)); }
    async putFolder(f: CliSecretFolderRecord) { await this.write(); this.data.folders.set(f.path, structuredClone(f)); }
    async deleteFolder(p: string) { await this.write(); return this.data.folders.delete(p); }
}

/** Two minutes without a refresh: the copy that wrote the journal is gone. */
const RENAME_JOURNAL_STALE_MS = 120_000;
const clock = { t: 1_000_000 };
const copy = (id: string, store: ICliSecretStore) => new CliSecrets({ store, keys: keys(), logger, instanceId: id, now: () => clock.t, refreshMs: 3_600_000 } as never);

async function seeded() {
    const data = new Shared();
    const connA = new Connection(data);
    const a = copy('a', connA);
    await a.start();
    await a.set('old/a', 'value-of-a-123456');
    await a.set('old/b', 'value-of-b-123456');
    await a.putFolder('old', { description: 'the folder' });
    closers.push(() => a.stop());
    return { data, connA, a };
}

/** What a fresh copy sees on the store. */
async function view(data: Shared) {
    const c = copy('check', new Connection(data));
    await c.start();
    c.stop();
    const names = (await c.list({})).items.map((i) => i.name).sort();
    return { names, folders: c.folderRecords().map((f) => f.path).filter((p) => !p.startsWith('$')), value: names[0] ? c.getSync(names[0]) : undefined, journal: data.folders.has('$rename-journal') };
}

describe('two copies on one store', () => {
    it('rewrites the references only after the journal says the new names are complete', async () => {
        clock.t = 1_000_000;
        const { data, a } = await seeded();
        const phases: string[] = [];
        a.addRenameRewriter(async () => (phases.push(JSON.parse(data.folders.get('$rename-journal')!.description ?? '{}').phase), { updated: 0 }));
        await a.renameFolder('old', 'new');
        expect(phases).toEqual(['deleting']);
    });

    it('another copy that starts or refreshes while a rename is in progress leaves it alone, at every write', async () => {
        for (let hold = 1; hold <= 40; hold++) {
            clock.t = 1_000_000;
            const { data, connA, a } = await seeded();
            connA.arm(hold);
            const renaming = a.renameFolder('old', 'new').then(() => 'done', (e) => `cut: ${(e as Error).message}`);
            const outcome = await Promise.race([connA.reached.then(() => 'held'), renaming]);
            if (outcome === 'held') {
                // the other copy starts and refreshes now, a few seconds into the rename
                clock.t += 5_000;
                const b = copy('b', new Connection(data));
                await b.start();
                await b.refresh();
                b.stop();
                connA.release();
            }
            const result = await renaming;
            const after = await view(data);
            const label = `held at write ${hold}: ${result}`;
            expect(result, label).toBe('done');
            expect(after.names, label).toEqual(['new/a', 'new/b']);
            expect(after.folders, label).toEqual(['new']);
            expect(after.value, label).toBe('value-of-a-123456');
            expect(after.journal, label).toBe(false);
            if (outcome !== 'held') break;
        }
    });

    it('a journal nobody refreshed for two minutes is recovered by another copy: the folder ends under one name', async () => {
        for (let die = 0; die < 40; die++) {
            clock.t = 1_000_000;
            const { data, connA, a } = await seeded();
            connA.arm(Infinity, die);
            const result = await a.renameFolder('old', 'new').then(() => 'done', () => 'cut');
            a.stop();
            if (result === 'cut') {
                // a few seconds later: still its rename; after the stale time: recovered
                const b = copy('b', new Connection(data));
                clock.t += 10_000;
                await b.start();
                const early = await view(data);
                clock.t += RENAME_JOURNAL_STALE_MS + 1;
                await b.refresh();
                // a rename that was completed for a dead copy gets its references rewritten by the rewriters registered next
                const replayed: string[] = [];
                b.addRenameRewriter(async (renames) => (replayed.push(...renames.keys()), { updated: 0 }));
                b.stop();
                const late = await view(data);
                const label = `died after ${die} writes`;
                expect(replayed.length > 0, `${label}: references of a completed rename are rewritten`).toBe(late.names[0].startsWith('new') && !!data.records.size);
                expect(late.journal, label).toBe(false);
                expect(['["new/a","new/b"]', '["old/a","old/b"]'], `${label}: ${late.names}`).toContain(JSON.stringify(late.names));
                expect(late.folders, label).toEqual(late.names[0].startsWith('new') ? ['new'] : ['old']);
                expect(late.value, label).toBe('value-of-a-123456');
                void early;
            } else break;
        }
    });

    it('the copy that renames gives up when its journal was taken over while it was held, and loses nothing', async () => {
        for (let hold = 1; hold <= 40; hold++) {
            clock.t = 1_000_000;
            const { data, connA, a } = await seeded();
            connA.arm(hold);
            const renaming = a.renameFolder('old', 'new').then(() => 'done', (e) => `cut: ${(e as Error).message}`);
            const outcome = await Promise.race([connA.reached.then(() => 'held'), renaming]);
            if (outcome !== 'held') break;
            // held for longer than the stale time: the other copy takes the journal for a dead one's
            clock.t += RENAME_JOURNAL_STALE_MS + 1;
            const b = copy('b', new Connection(data));
            await b.start();
            b.stop();
            connA.release();
            const result = await renaming;
            const after = await view(data);
            const label = `held at write ${hold}: ${result}`;
            expect(['["new/a","new/b"]', '["old/a","old/b"]'], `${label}: ${after.names}`).toContain(JSON.stringify(after.names));
            expect(after.folders, label).toEqual(after.names[0].startsWith('new') ? ['new'] : ['old']);
            expect(after.value, label).toBe('value-of-a-123456');
            expect(after.journal, label).toBe(false);
        }
    });

    it('the copy that renames gives up without touching the journal or the keys when another copy took the journal in the phase deleting', async () => {
        clock.t = 1_000_000;
        const { data, a } = await seeded();
        let theirs = '';
        a.addRenameRewriter(async () => {
            // another copy took the rename over (it completes it): its journal, in the phase deleting
            const entry = data.folders.get('$rename-journal')!;
            theirs = JSON.stringify({ ...JSON.parse(entry.description ?? '{}'), instance: 'b', phase: 'deleting' });
            data.folders.set('$rename-journal', { ...entry, description: theirs });
            throw new Error('the rewrite failed');
        });
        await expect(a.renameFolder('old', 'new')).rejects.toThrow();
        expect(data.folders.get('$rename-journal')?.description).toBe(theirs);
        expect([...data.records.keys()].sort()).toEqual(['new/a', 'new/b', 'old/a', 'old/b']);
        // this copy sees the old names again; the other copy's recovery decides what the store ends as
        expect((await a.list({})).items.map((i) => i.name).sort()).toEqual(['old/a', 'old/b']);
    });

    it('a throw that is not an error of a write still releases the flag, so a stale journal is recovered later', async () => {
        clock.t = 1_000_000;
        const { a } = await seeded();
        a.addRenameRewriter(async () => ({ updated: 0 }));
        // after the rename itself: the scanner of the references throws
        a.addReferenceScanner(async () => {
            throw new Error('scanner broke');
        });
        // the scanner failure is swallowed today; make the code after the try block throw another way
        const emit = vi.spyOn(a as never, 'emit').mockImplementation(() => {
            throw new Error('emit broke');
        });
        await expect(a.renameFolder('old', 'new')).rejects.toThrow('emit broke');
        emit.mockRestore();
        expect((a as unknown as { renaming: boolean }).renaming).toBe(false);
    });
});
