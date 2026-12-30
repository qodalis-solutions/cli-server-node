/** The mime table, the `fs:changed` events of the new operations, the permissions the gate asks for, and the MCP tools. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { DEFAULT_MIME, FileUsageRegistry, InMemoryFileStorageProvider, kindOfMime, mimeOf } from '@qodalis/server-plugin-filesystem';
import { requiredServerPermissions } from '../auth/qd-server-auth-gate';
import { withFileStorageEvents } from '../filesystem/file-storage-events';
import { FileService } from '../filesystem/file-service';
import { FilesystemMcpToolProvider } from '../mcp/providers/filesystem-provider';
import type { McpTool } from '../mcp/mcp-types';
import { appFor, makeHarness } from './fs-contract-harness';

describe('mime table (mime-1)', () => {
    it('mime-1: the extension after the last dot, lower-cased; a name without one, or only a leading dot, and unknown ones are application/octet-stream', () => {
        expect(mimeOf('a.PNG')).toBe('image/png');
        expect(mimeOf('archive.tar.gz')).toBe('application/gzip');
        expect(mimeOf('x.svg')).toBe('image/svg+xml');
        expect(mimeOf('font.WOFF2')).toBe('font/woff2');
        expect(mimeOf('doc.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        expect(mimeOf('notes.md')).toBe('text/markdown');
        expect(mimeOf('data.json')).toBe('application/json');
        expect(mimeOf('clip.mp4')).toBe('video/mp4');
        for (const name of ['noext', '.env', 'file.', 'a.unknownext', '']) expect(mimeOf(name)).toBe(DEFAULT_MIME);
    });

    it('mime-2: the kind groups', () => {
        expect(kindOfMime('image/svg+xml')).toBe('image');
        expect(kindOfMime('video/webm')).toBe('video');
        expect(kindOfMime('audio/mpeg')).toBe('audio');
        expect(kindOfMime('font/woff')).toBe('font');
        expect(kindOfMime('application/vnd.ms-fontobject')).toBe('font');
        for (const m of ['application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/msword', 'application/vnd.oasis.opendocument.text', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']) {
            expect(kindOfMime(m)).toBe('document');
        }
        for (const m of ['application/zip', 'application/octet-stream', 'text/html', 'application/json']) expect(kindOfMime(m)).toBeUndefined();
    });
});

describe('fs:changed events of the new operations (events-1)', () => {
    it('events-1: write, rename, move, copy, upload, mkdir and rm each publish one fs:changed with their action', async () => {
        const events: Array<{ action: string; path: string; newPath?: string }> = [];
        const bus = { publish: async (_name: string, payload: { action: string; path: string; newPath?: string }) => void events.push(payload) };
        const provider = withFileStorageEvents(new InMemoryFileStorageProvider(), bus as never);
        const h = { provider } as never;
        const { app } = appFor(h, {}, new FileUsageRegistry());
        await request(app).post('/fs/mkdir').send({ path: '/d' }).expect(200);
        await request(app).put('/fs/write').query({ path: '/d/a.txt' }).set('If-None-Match', '*').set('Content-Type', 'text/plain').send('a').expect(200);
        await request(app).post('/fs/upload').field('path', '/d').field('conflict', 'fail').attach('file', Buffer.from('u'), 'u.txt').expect(200);
        await request(app).post('/fs/rename').send({ path: '/d/a.txt', name: 'b.txt' }).expect(200);
        await provider.mkdir('/e');
        await request(app).post('/fs/move').send({ from: ['/d/b.txt'], to: '/e' }).expect(200);
        await request(app).post('/fs/copy').send({ from: ['/e/b.txt'], to: '/d' }).expect(200);
        await request(app).delete('/fs/rm').query({ path: '/d' }).expect(200);
        expect(events.map((e) => e.action)).toEqual(['mkdir', 'write', 'upload', 'move', 'mkdir', 'move', 'copy', 'delete']);
        expect(events[3]).toMatchObject({ path: '/d/a.txt', newPath: '/d/b.txt' });
        expect(events[1]).toMatchObject({ path: '/d/a.txt' });
    });
});

describe('permissions of the new routes (gate-1)', () => {
    const options = { registry: {}, qdPrefixes: ['/api/v1/qd'] } as never;
    const need = (method: string, op: string) => requiredServerPermissions(method, `/api/qd/fs/${op}`, undefined, options);
    it('gate-1: reading is files:read (roots, ls, cat, stat, download, search, zip, usage); everything that changes is files:write', () => {
        for (const [method, op] of [['GET', 'roots'], ['GET', 'ls'], ['GET', 'cat'], ['GET', 'stat'], ['GET', 'download'], ['GET', 'search'], ['POST', 'zip'], ['POST', 'usage'], ['POST', 'ticket']]) {
            expect(need(method, op), `${method} ${op}`).toEqual(['files:read']);
        }
        for (const [method, op] of [['PUT', 'write'], ['POST', 'rename'], ['POST', 'move'], ['POST', 'copy'], ['POST', 'upload'], ['POST', 'mkdir'], ['DELETE', 'rm'], ['POST', 'rm']]) {
            expect(need(method, op), `${method} ${op}`).toEqual(['files:write']);
        }
    });
});

describe('MCP fs tools (mcp-1)', () => {
    const call = async (tools: McpTool[], name: string, args: Record<string, unknown>) => {
        const tool = tools.find((t) => t.name === name);
        if (!tool) throw new Error(`no tool ${name}`);
        return tool.call(args, { signal: new AbortController().signal, request: {} as never });
    };

    it('mcp-1: fs_write with a precondition, fs_rename, fs_move, fs_copy, fs_search and fs_usage share the service of the routes', async () => {
        const h = await makeHarness('in-memory');
        const registry = new FileUsageRegistry();
        registry.register({
            plugin: 'site',
            usages: async (paths) => new Map(paths.filter((p) => p === '/docs/b.txt').map((p) => [p, [{ plugin: 'site', label: 'Site Blog: 1 pages' }]])),
        });
        const service = new FileService(h.provider, {}, registry);
        const tools = new FilesystemMcpToolProvider(h.provider, service).getTools();
        expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['fs_write', 'fs_rename', 'fs_move', 'fs_copy', 'fs_search', 'fs_usage']));
        expect(tools.find((t) => t.name === 'fs_rename')!.requiredPermissions).toEqual(['files:write']);
        expect(tools.find((t) => t.name === 'fs_search')!.requiredPermissions).toEqual(['files:read']);
        expect(tools.find((t) => t.name === 'fs_usage')!.requiredPermissions).toEqual(['files:read']);

        await call(tools, 'fs_mkdir', { path: '/docs' });
        const created = await call(tools, 'fs_write', { path: '/docs/a.txt', content: 'one', createOnly: true });
        expect(created.isError).toBe(false);
        const etag = (created.structured as { etag: string }).etag;
        expect(etag).toMatch(/^[0-9A-Za-z._-]+$/);
        expect((await call(tools, 'fs_write', { path: '/docs/a.txt', content: 'two', createOnly: true })).isError).toBe(true);
        expect((await call(tools, 'fs_write', { path: '/docs/a.txt', content: 'stale', ifMatch: 'nope' })).isError).toBe(true);
        expect((await call(tools, 'fs_write', { path: '/docs/a.txt', content: 'second', ifMatch: etag })).isError).toBe(false);
        // without a precondition the write overwrites, as before
        expect((await call(tools, 'fs_write', { path: '/docs/a.txt', content: 'third' })).isError).toBe(false);
        expect(await h.provider.readFile('/docs/a.txt')).toBe('third');

        expect((await call(tools, 'fs_rename', { path: '/docs/a.txt', name: 'b.txt' })).isError).toBe(false);
        expect((await call(tools, 'fs_rename', { path: '/docs/b.txt', name: 'bad/name' })).isError).toBe(true);
        await call(tools, 'fs_mkdir', { path: '/more' });
        const moved = await call(tools, 'fs_copy', { from: ['/docs/b.txt'], to: '/more' });
        expect(moved.isError).toBe(false);
        expect(await h.provider.exists('/more/b.txt')).toBe(true);
        expect((await call(tools, 'fs_copy', { from: ['/docs/b.txt'], to: '/more' })).structured).toMatchObject({ results: [{ path: '/more/b (2).txt' }] });
        expect((await call(tools, 'fs_move', { from: ['/more/b (2).txt'], to: '/docs' })).isError).toBe(false);
        expect((await call(tools, 'fs_move', { from: ['/nowhere'], to: '/docs' })).isError).toBe(true);

        const found = await call(tools, 'fs_search', { path: '/', q: 'B' });
        expect((found.structured as { items: Array<{ path: string }> }).items.map((i) => i.path)).toEqual(['/docs/b (2).txt', '/docs/b.txt', '/more/b.txt']);
        const usage = await call(tools, 'fs_usage', { paths: ['/docs/b.txt', '/more/b.txt'] });
        expect((usage.structured as { items: Array<{ usages: unknown[] }> }).items.map((i) => i.usages.length)).toEqual([1, 0]);
        // delete honours the usage guard; force passes it
        expect((await call(tools, 'fs_delete', { path: '/docs/b.txt' })).isError).toBe(true);
        expect((await call(tools, 'fs_delete', { path: '/docs/b.txt', force: true })).isError).toBe(false);
        // the old tools keep their shape
        const read = await call(tools, 'fs_read', { path: '/more/b.txt' });
        expect(read.text).toBe('third');
        h.cleanup();
    });
});

describe('storages keep bytes that are not text (bytes-1)', () => {
    it('bytes-1: the JSON file storage stores non-UTF-8 bytes as base64 and returns them unchanged after a reload; text stays text', async () => {
        const { mkdtempSync, readFileSync, rmSync } = await import('fs');
        const { tmpdir } = await import('os');
        const { join } = await import('path');
        const { JsonFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-json');
        const dir = mkdtempSync(join(tmpdir(), 'qd-json-bytes-'));
        try {
            const file = join(dir, 'fs.json');
            const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
            const first = new JsonFileStorageProvider({ filePath: file });
            await first.uploadFile('/pic.bin', bytes);
            await first.writeFile('/note.txt', 'héllo');
            const second = new JsonFileStorageProvider({ filePath: file });
            const chunks: Buffer[] = [];
            for await (const c of await second.getDownloadStream('/pic.bin')) chunks.push(Buffer.from(c));
            expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
            expect((await second.stat('/pic.bin')).size).toBe(256);
            expect(await second.readFile('/note.txt')).toBe('héllo');
            const stored = JSON.parse(readFileSync(file, 'utf-8'));
            const text = JSON.stringify(stored);
            expect(text).toContain('"encoding":"base64"');
            expect(text).toContain('héllo');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
