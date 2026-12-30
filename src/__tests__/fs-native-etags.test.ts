/** The json and sqlite storages keep a change counter per file: etags cost no content read and change with every write. */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { IFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { FileExistsError, WriteConflictError } from '@qodalis/server-plugin-filesystem';

const tmpDirs: string[] = [];
afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function make(kind: 'json' | 'sqlite'): Promise<{ provider: IFileStorageProvider; reopen: () => Promise<IFileStorageProvider> }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-etag-'));
    tmpDirs.push(dir);
    const open = async (): Promise<IFileStorageProvider> => {
        if (kind === 'json') {
            const { JsonFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-json');
            return new JsonFileStorageProvider({ filePath: path.join(dir, 'fs.json') });
        }
        const { SqliteFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-sqlite');
        const p = new SqliteFileStorageProvider({ dbPath: path.join(dir, 'fs.db') });
        await p.ready;
        return p;
    };
    return { provider: await open(), reopen: open };
}

describe.each(['json', 'sqlite'] as const)('native etags (%s)', (kind) => {
    it('has an etag member; stat, list and etag() agree; directories have none', async () => {
        const { provider } = await make(kind);
        await provider.mkdir('/d', true);
        await provider.writeFile('/d/a.txt', 'one');
        const etag = await provider.etag!('/d/a.txt');
        expect(etag).toMatch(/^[0-9a-f-]+$/);
        expect((await provider.stat('/d/a.txt')).etag).toBe(etag);
        expect((await provider.list('/d')).find((e) => e.name === 'a.txt')?.etag).toBe(etag);
        expect((await provider.stat('/d')).etag).toBeUndefined();
        expect((await provider.list('/')).find((e) => e.name === 'd')?.etag).toBeUndefined();
        await expect(provider.etag!('/d')).rejects.toThrow();
        await expect(provider.etag!('/nope')).rejects.toThrow();
    });

    it('every write changes it, even with the same size inside one millisecond; reads and mkdir do not', async () => {
        const { provider } = await make(kind);
        await provider.writeFile('/a.txt', 'aaaa');
        const seen = new Set<string>([await provider.etag!('/a.txt')]);
        for (const body of ['bbbb', 'cccc', 'dddd', 'aaaa']) {
            await provider.writeFile('/a.txt', body);
            seen.add(await provider.etag!('/a.txt'));
        }
        expect(seen.size).toBe(5);
        const stable = await provider.etag!('/a.txt');
        await provider.readFile('/a.txt');
        await provider.mkdir('/other', true);
        await provider.writeFile('/b.txt', 'zzzz');
        expect(await provider.etag!('/a.txt')).toBe(stable);
    });

    it('a deleted and re-created file never gets its old etag back; a copy has its own', async () => {
        const { provider } = await make(kind);
        await provider.writeFile('/a.txt', 'x');
        const first = await provider.etag!('/a.txt');
        await provider.remove('/a.txt');
        await provider.writeFile('/a.txt', 'x');
        expect(await provider.etag!('/a.txt')).not.toBe(first);
        await provider.copy('/a.txt', '/c.txt');
        expect(await provider.etag!('/c.txt')).not.toBe(await provider.etag!('/a.txt'));
    });

    it('a storage made again (its file deleted) never repeats an etag for a path with other bytes', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-etag-'));
        tmpDirs.push(dir);
        const file = path.join(dir, kind === 'json' ? 'fs.json' : 'fs.db');
        const open = async (): Promise<IFileStorageProvider> => {
            if (kind === 'json') {
                const { JsonFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-json');
                return new JsonFileStorageProvider({ filePath: file });
            }
            const { SqliteFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-sqlite');
            const p = new SqliteFileStorageProvider({ dbPath: file });
            await p.ready;
            return p;
        };
        const first = await open();
        await first.writeFile('/a.png', 'one');
        const before = await first.etag!('/a.png');
        (first as unknown as { close?: () => void }).close?.();
        for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
        await new Promise((r) => setTimeout(r, 5));
        const again = await open();
        await again.writeFile('/a.png', 'two, other bytes');
        expect(await again.etag!('/a.png')).not.toBe(before);
    });

    it('stat, list and etag never read the content', async () => {
        const { provider } = await make(kind);
        await provider.writeFile('/a.txt', 'x');
        const reads: string[] = [];
        for (const name of ['readFile', 'getDownloadStream', 'readBytes', 'readRange'] as const) {
            const original = (provider as never)[name] as ((...a: unknown[]) => unknown) | undefined;
            if (!original) continue;
            (provider as never)[name] = ((...a: unknown[]) => (reads.push(name), original.apply(provider, a))) as never;
        }
        await provider.stat('/a.txt');
        await provider.list('/');
        await provider.etag!('/a.txt');
        expect(reads).toEqual([]);
    });

    it('survives a restart; writeFileIf checks the condition natively', async () => {
        const { provider, reopen } = await make(kind);
        await provider.writeFile('/a.txt', 'x');
        const etag = await provider.etag!('/a.txt');
        const again = await reopen();
        expect(await again.etag!('/a.txt')).toBe(etag);
        await again.writeFile('/b.txt', 'y');
        expect(await again.etag!('/b.txt')).not.toBe(etag);

        await expect(again.writeFileIf!('/a.txt', Buffer.from('z'), { ifMatch: 'stale' })).rejects.toBeInstanceOf(WriteConflictError);
        await expect(again.writeFileIf!('/nope.txt', Buffer.from('z'), { ifMatch: etag })).rejects.toBeInstanceOf(WriteConflictError);
        await expect(again.writeFileIf!('/a.txt', Buffer.from('z'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(FileExistsError);
        const written = await again.writeFileIf!('/a.txt', Buffer.from('z'), { ifMatch: etag });
        expect(written.etag).toBe(await again.etag!('/a.txt'));
        expect(written.etag).not.toBe(etag);
        expect(await again.readFile('/a.txt')).toBe('z');
        const created = await again.writeFileIf!('/new.txt', Buffer.from('n'), { ifNoneMatch: '*' });
        expect(created.etag).toBe(await again.etag!('/new.txt'));
    });
});
