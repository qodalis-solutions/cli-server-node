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
