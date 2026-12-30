import { Readable } from 'stream';
import { IFileStorageProvider } from '../i-file-storage-provider';
import { FileEntry, FileRoot, FileStat, SearchOptions, SearchResult } from '../models';
import { PermissionDeniedError } from '../errors';
import { storageOps } from '../provider-defaults';

/**
 * A storage that only reads: listing, reading, stat, exists, downloads, ranges, etags and search go to `inner`; writing, creating,
 * deleting, copying and moving (`writeFileIf` too) throw {@link PermissionDeniedError} (403 from the filesystem API). Keeps the inner
 * storage's `name`; its roots answer `writable: false`.
 */
export function readOnlyFileStorage(inner: IFileStorageProvider): IFileStorageProvider {
    const denied = async (path: string): Promise<never> => {
        throw new PermissionDeniedError(`${path} (read-only)`);
    };
    const ops = storageOps(inner);
    return {
        name: inner.name,
        list: (path: string): Promise<FileEntry[]> => inner.list(path),
        readFile: (path: string): Promise<string> => inner.readFile(path),
        stat: (path: string): Promise<FileStat> => inner.stat(path),
        exists: (path: string): Promise<boolean> => inner.exists(path),
        getDownloadStream: (path: string): Promise<Readable> => inner.getDownloadStream(path),
        writeFile: (path: string) => denied(path),
        mkdir: (path: string) => denied(path),
        remove: (path: string) => denied(path),
        copy: (_src: string, dest: string) => denied(dest),
        move: (src: string) => denied(src),
        uploadFile: (path: string) => denied(path),
        roots: async (): Promise<FileRoot[]> => (await ops.roots()).map((r) => ({ ...r, writable: false })),
        etag: (path: string) => ops.etag(path),
        readRange: (path: string, start: number, end: number) => ops.readRange(path, start, end),
        readBytes: (path: string, max: number) => ops.readBytes(path, max),
        writeFileIf: (path: string) => denied(path),
        writeStream: (path: string) => denied(path),
        search: (root: string, q: string, options: SearchOptions): Promise<SearchResult> => ops.search(root, q, options),
    };
}
