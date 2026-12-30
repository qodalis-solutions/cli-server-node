/** Review 2026-12-30, M3: S3 copy/move encode CopySource like the service decodes it; `..` never reaches a key. */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const store = new Map<string, string>();
const sent: Array<Record<string, unknown>> = [];

/** The service decodes CopySource as a URL path (`%XX`, `+` stays `+`), and reads `?versionId=` as a query. */
function decodeCopySource(raw: string): { bucket: string; key: string; versionId?: string } {
    const q = raw.indexOf('?');
    const pathPart = q < 0 ? raw : raw.slice(0, q);
    const versionId = q < 0 ? undefined : new URLSearchParams(raw.slice(q + 1)).get('versionId') ?? undefined;
    const decoded = decodeURIComponent(pathPart);
    const slash = decoded.indexOf('/');
    return { bucket: decoded.slice(0, slash), key: decoded.slice(slash + 1), versionId };
}
const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });

vi.mock('@aws-sdk/client-s3', () => {
    const command = (type: string) =>
        vi.fn(function (this: Record<string, unknown>, input: Record<string, unknown>) {
            Object.assign(this, { _type: type, ...input });
        });
    return {
        S3Client: vi.fn(function (this: { send: unknown }) {
            this.send = async (cmd: Record<string, any>) => {
                sent.push(cmd);
                switch (cmd._type) {
                    case 'HeadObject':
                        if (!store.has(cmd.Key)) throw notFound();
                        return { ContentLength: store.get(cmd.Key)!.length, ETag: '"e"', LastModified: new Date() };
                    case 'CopyObject': {
                        const src = decodeCopySource(cmd.CopySource);
                        if (src.versionId) throw new Error('a version was copied');
                        if (!store.has(src.key)) throw notFound();
                        store.set(cmd.Key, store.get(src.key)!);
                        return {};
                    }
                    case 'PutObject':
                        store.set(cmd.Key, String(cmd.Body));
                        return {};
                    case 'DeleteObject':
                        store.delete(cmd.Key);
                        return {};
                    case 'DeleteObjects':
                        for (const o of cmd.Delete.Objects) store.delete(o.Key);
                        return {};
                    case 'ListObjectsV2':
                        return { Contents: [...store.keys()].filter((k) => k.startsWith(cmd.Prefix ?? '')).map((Key) => ({ Key, Size: 1 })), IsTruncated: false };
                    default:
                        throw new Error(`unexpected ${cmd._type}`);
                }
            };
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
import { FileService } from '../filesystem/file-service';

const NAMES = ['100% done.txt', 'a+b.txt', 'c#d.txt', 'what?.txt', 'with space.txt', 'ünï-日本.txt', 'a.txt?versionId=X'];

describe('S3 CopySource encoding (m3)', () => {
    let provider: S3FileStorageProvider;
    beforeEach(() => {
        store.clear();
        sent.length = 0;
        provider = new S3FileStorageProvider({ bucket: 'b', region: 'us-east-1', prefix: 'p/' });
        store.set('p/a.txt', 'the plain a.txt');
        store.set('p/dir/', '');
    });

    it.each(NAMES)('copy and move of %s keep the name and copy that key only', async (name) => {
        store.set(`p/${name}`, 'content');
        await provider.copy(`/${name}`, `/dir/${name}`);
        expect(store.get(`p/dir/${name}`)).toBe('content');
        await provider.move(`/dir/${name}`, `/dir/moved ${name}`);
        expect(store.get(`p/dir/moved ${name}`)).toBe('content');
        expect(store.has(`p/dir/${name}`)).toBe(false);
    });

    it('a folder with such names copies every object', async () => {
        for (const n of NAMES) store.set(`p/src/${n}`, n);
        await provider.copy('/src', '/dst');
        for (const n of NAMES) expect(store.get(`p/dst/${n}`), n).toBe(n);
    });

    it('.. is refused by the service on s3 as everywhere, so it never reaches a key', async () => {
        const service = new FileService(provider);
        await expect(service.stat('/../other/x')).rejects.toMatchObject({ code: 'forbidden' });
        expect(sent.filter((c) => String(c.Key ?? '').includes('..'))).toEqual([]);
    });
});
