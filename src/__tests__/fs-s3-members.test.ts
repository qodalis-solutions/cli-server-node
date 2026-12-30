/** The S3 storage's own versions of the new provider members (cases `s3-*` of `plugins/filesystem/CONTRACT.md`), against the SDK mock. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Readable } from 'stream';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-s3', () => {
    const command = (type: string) =>
        vi.fn(function (this: Record<string, unknown>, input: Record<string, unknown>) {
            Object.assign(this, { _type: type, ...input });
        });
    return {
        S3Client: vi.fn(function (this: { send: unknown }) {
            this.send = mockSend;
        }),
        ListObjectsV2Command: command('ListObjectsV2'),
        GetObjectCommand: command('GetObject'),
        PutObjectCommand: command('PutObject'),
        DeleteObjectCommand: command('DeleteObject'),
        DeleteObjectsCommand: command('DeleteObjects'),
        HeadObjectCommand: command('HeadObject'),
        CopyObjectCommand: command('CopyObject'),
    };
});

import { S3FileStorageProvider } from '@qodalis/server-plugin-filesystem-s3';
import express from 'express';
import request from 'supertest';
import { createFilesystemRouter } from '../controllers/filesystem-controller';
import { FileExistsError, FileNotFoundError, WriteConflictError } from '@qodalis/server-plugin-filesystem';

const s3Error = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

describe('S3FileStorageProvider: members of the filesystem API', () => {
    let provider: S3FileStorageProvider;
    beforeEach(() => {
        mockSend.mockReset();
        provider = new S3FileStorageProvider({ bucket: 'b', region: 'us-east-1' });
    });

    it('s3-1: the etag is the object\'s own ETag without quotes, in etag(), stat and list', async () => {
        mockSend.mockResolvedValueOnce({ ETag: '"abc123-2"', ContentLength: 5, LastModified: new Date('2026-01-01T00:00:00Z') });
        expect(await provider.etag('/a.txt')).toBe('abc123-2');
        expect(mockSend.mock.calls[0][0]).toMatchObject({ _type: 'HeadObject', Bucket: 'b', Key: 'a.txt' });
        mockSend.mockResolvedValueOnce({ ETag: '"e1"', ContentLength: 5, LastModified: new Date('2026-01-01T00:00:00Z') });
        expect((await provider.stat('/a.txt')).etag).toBe('e1');
        mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'a.txt', Size: 3, ETag: '"e2"', LastModified: new Date('2026-01-01T00:00:00Z') }], CommonPrefixes: [{ Prefix: 'dir/' }] });
        const entries = await provider.list('/');
        expect(entries.find((e) => e.name === 'a.txt')!.etag).toBe('e2');
        expect(entries.find((e) => e.name === 'dir')!.etag).toBeUndefined();
        mockSend.mockRejectedValueOnce(s3Error('NotFound', 404));
        await expect(provider.etag('/missing')).rejects.toBeInstanceOf(FileNotFoundError);
    });

    it('s3-2: readRange is a ranged GET (inclusive bytes) and answers the body', async () => {
        mockSend.mockResolvedValueOnce({ Body: Readable.from(Buffer.from('234')) });
        const stream = await provider.readRange('/a.txt', 2, 4);
        expect(mockSend.mock.calls[0][0]).toMatchObject({ _type: 'GetObject', Key: 'a.txt', Range: 'bytes=2-4' });
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(Buffer.from(c));
        expect(Buffer.concat(chunks).toString()).toBe('234');
        mockSend.mockRejectedValueOnce(s3Error('NoSuchKey', 404));
        await expect(provider.readRange('/x', 0, 1)).rejects.toBeInstanceOf(FileNotFoundError);
    });

    it('s3-3: writeFileIf puts with S3\'s own If-Match / If-None-Match and answers the new ETag', async () => {
        mockSend.mockResolvedValueOnce({ ETag: '"new1"' });
        expect(await provider.writeFileIf('/a.txt', Buffer.from('x'), { ifMatch: 'old1' })).toEqual({ etag: 'new1' });
        expect(mockSend.mock.calls[0][0]).toMatchObject({ _type: 'PutObject', Key: 'a.txt', IfMatch: '"old1"' });
        expect(mockSend.mock.calls[0][0].IfNoneMatch).toBeUndefined();
        mockSend.mockResolvedValueOnce({ ETag: '"new2"' });
        await provider.writeFileIf('/b.txt', Buffer.from('x'), { ifNoneMatch: '*' });
        expect(mockSend.mock.calls[1][0]).toMatchObject({ _type: 'PutObject', Key: 'b.txt', IfNoneMatch: '*' });
        expect(mockSend.mock.calls[1][0].IfMatch).toBeUndefined();
    });

    it('s3-4: a failed condition is FileExistsError (If-None-Match) or WriteConflictError with the current ETag (If-Match); a missing key is a conflict with null', async () => {
        mockSend.mockRejectedValueOnce(s3Error('PreconditionFailed', 412));
        await expect(provider.writeFileIf('/a.txt', Buffer.from('x'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(FileExistsError);
        mockSend.mockRejectedValueOnce(s3Error('PreconditionFailed', 412)).mockResolvedValueOnce({ ETag: '"current"' });
        const conflict = await provider.writeFileIf('/a.txt', Buffer.from('x'), { ifMatch: 'stale' }).catch((e) => e);
        expect(conflict).toBeInstanceOf(WriteConflictError);
        expect(conflict.etag).toBe('current');
        mockSend.mockRejectedValueOnce(s3Error('NoSuchKey', 404));
        const gone = await provider.writeFileIf('/gone', Buffer.from('x'), { ifMatch: 'x' }).catch((e) => e);
        expect(gone).toBeInstanceOf(WriteConflictError);
        expect(gone.etag).toBeNull();
        mockSend.mockRejectedValueOnce(s3Error('InternalError', 500));
        await expect(provider.writeFileIf('/a', Buffer.from('x'), { ifMatch: 'x' })).rejects.toThrow('InternalError');
    });

    it('s3-5: writeStream sends the stream itself with its ContentLength (no buffering)', async () => {
        mockSend.mockResolvedValueOnce({});
        const body = Readable.from([Buffer.from('abc')]);
        await provider.writeStream('/up/a.bin', body, 3);
        expect(mockSend.mock.calls[0][0]).toMatchObject({ _type: 'PutObject', Bucket: 'b', Key: 'up/a.bin', ContentLength: 3 });
        expect(mockSend.mock.calls[0][0].Body).toBe(body);
    });
});

describe('S3FileStorageProvider: listing more than one S3 page (s3-6)', () => {
    /** A bucket of `files` keys and `dirs` folders at the root whose ListObjectsV2 answers `pageSize` entries per call. */
    function fakeBucket(files: number, dirs: number, pageSize: number) {
        const all = [
            ...Array.from({ length: dirs }, (_, i) => ({ dir: true, name: `d${String(i).padStart(3, '0')}` })),
            ...Array.from({ length: files }, (_, i) => ({ dir: false, name: `f${String(i).padStart(3, '0')}.txt` })),
        ];
        const calls: Array<string | undefined> = [];
        mockSend.mockReset();
        mockSend.mockImplementation(async (cmd: { _type: string; ContinuationToken?: string }) => {
            if (cmd._type !== 'ListObjectsV2') throw new Error(`unexpected ${cmd._type}`);
            calls.push(cmd.ContinuationToken);
            const from = cmd.ContinuationToken ? Number(cmd.ContinuationToken) : 0;
            const slice = all.slice(from, from + pageSize);
            const next = from + pageSize < all.length ? String(from + pageSize) : undefined;
            return {
                CommonPrefixes: slice.filter((e) => e.dir).map((e) => ({ Prefix: `${e.name}/` })),
                Contents: slice.filter((e) => !e.dir).map((e) => ({ Key: e.name, Size: 1, ETag: `"e-${e.name}"`, LastModified: new Date('2026-01-01T00:00:00Z') })),
                IsTruncated: next !== undefined,
                NextContinuationToken: next,
            };
        });
        return { calls };
    }

    it('list() follows the continuation token until the folder is complete', async () => {
        const bucket = fakeBucket(7, 3, 4);
        const entries = await new S3FileStorageProvider({ bucket: 'b', region: 'us-east-1' }).list('/');
        expect(entries).toHaveLength(10);
        expect(bucket.calls).toEqual([undefined, '4', '8']);
    });

    it('GET /ls returns every entry through the API\'s own page and size, with total', async () => {
        fakeBucket(25, 5, 4); // 30 entries, 8 S3 pages
        const app = express();
        app.use('/fs', createFilesystemRouter(new S3FileStorageProvider({ bucket: 'b', region: 'us-east-1' })));
        const first = await request(app).get('/fs/ls').query({ path: '/', page: 1, size: 12 }).expect(200);
        expect(first.body.total).toBe(30);
        expect(first.body.items).toHaveLength(12);
        // directories first for every sort, then files by name
        expect(first.body.items.slice(0, 5).every((e: { type: string }) => e.type === 'directory')).toBe(true);
        const names: string[] = first.body.items.map((e: { name: string }) => e.name);
        for (const page of [2, 3]) {
            const res = await request(app).get('/fs/ls').query({ path: '/', page, size: 12 }).expect(200);
            expect(res.body.total).toBe(30);
            names.push(...res.body.items.map((e: { name: string }) => e.name));
        }
        expect(names).toHaveLength(30);
        expect(new Set(names).size).toBe(30);
        // without page: every entry too
        expect((await request(app).get('/fs/ls').query({ path: '/' }).expect(200)).body.entries).toHaveLength(30);
    });
});
