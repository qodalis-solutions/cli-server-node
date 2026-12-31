import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as nodePath from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { IFileStorageProvider } from '../i-file-storage-provider';
import { FileEntry, FileRoot, FileStat } from '../models';
import {
    FileNotFoundError,
    PermissionDeniedError,
    NotADirectoryError,
    IsADirectoryError,
} from '../errors';
import { QD_INSTALLED_PLUGIN } from '@qodalis/server-abstractions';
import { filesystemInstalledPlugin } from '../package-info';

/** The etag of a file on disk: its size and its modification time to the finest the file system keeps (not only to the millisecond). */
function etagOfStats(s: { size: number; mtimeMs: number }): string {
    return createHash('sha256').update(`${s.size}:${s.mtimeMs}`).digest('hex').slice(0, 32);
}

/** Configuration for the OS file storage provider. */
export interface OsProviderOptions {
    /** Absolute directory paths that the provider is allowed to access. */
    allowedPaths: string[];
}

/**
 * File storage provider that delegates to the host OS filesystem.
 * Path-traversal is prevented by validating all paths against an allowlist.
 */
export class OsFileStorageProvider implements IFileStorageProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [QD_INSTALLED_PLUGIN] = filesystemInstalledPlugin;

    readonly name = 'os';
    private readonly allowedPaths: string[];

    constructor(options: OsProviderOptions) {
        this.allowedPaths = options.allowedPaths.map((p) => nodePath.resolve(p));
    }

    private async validate(requestedPath: string): Promise<string> {
        const resolved = nodePath.resolve(requestedPath);

        // Walk up to find the longest existing ancestor, realpath it,
        // then reattach the remaining (non-existent) segments.
        // This prevents symlink-based path traversal when the full path
        // doesn't exist yet (e.g. write/mkdir to a new file under a symlink).
        let existing = resolved;
        const pendingSegments: string[] = [];
        while (true) {
            try {
                const real = await fs.realpath(existing);
                // Reattach pending segments
                const fullReal = pendingSegments.length > 0
                    ? nodePath.join(real, ...pendingSegments)
                    : real;

                // Safety check: pending segments should never contain '..'
                // after nodePath.resolve(), but guard against it anyway.
                if (pendingSegments.some((seg) => seg === '..')) {
                    throw new PermissionDeniedError(requestedPath);
                }

                const allowed = this.allowedPaths.some(
                    (ap) => fullReal === ap || fullReal.startsWith(ap + nodePath.sep),
                );
                if (!allowed) {
                    throw new PermissionDeniedError(requestedPath);
                }
                return fullReal;
            } catch (err) {
                if (err instanceof PermissionDeniedError) throw err;
                // A link whose target is missing cannot be resolved, so it would count as "inside" while a write follows it out of the root
                const link = await fs.lstat(existing).catch(() => undefined);
                if (link?.isSymbolicLink()) throw new PermissionDeniedError(requestedPath);
                const parent = nodePath.dirname(existing);
                if (parent === existing) {
                    // Reached filesystem root without finding an existing path
                    throw new PermissionDeniedError(requestedPath);
                }
                pendingSegments.unshift(nodePath.basename(existing));
                existing = parent;
            }
        }
    }

    /** Real paths of the allowed roots (symlinks resolved; the resolved path when a root does not exist). */
    private async allowedRoots(): Promise<Set<string>> {
        const roots = new Set<string>(this.allowedPaths);
        for (const ap of this.allowedPaths) {
            try {
                roots.add(await fs.realpath(ap));
            } catch {
                // a missing root: its resolved path is enough
            }
        }
        return roots;
    }

    /**
     * Refuses an operation that would delete or move an allowed root itself
     * (e.g. `rm` of the shared directory): only entries inside a root can be.
     */
    private async assertNotAllowedRoot(resolved: string, requestedPath: string): Promise<void> {
        if ((await this.allowedRoots()).has(resolved)) {
            throw new PermissionDeniedError(requestedPath);
        }
    }

    /**
     * The folders leading to the allowed roots below `path` (a folder above them, which is not served itself): `/`
     * lists `srv` for the root `/srv/files`, so a client starting at `/` (the Console's Filesystem page) can walk to
     * the roots. Empty when `path` is above none.
     */
    private async towardRoots(path: string): Promise<FileEntry[]> {
        const above = nodePath.resolve(path);
        const prefix = above.endsWith(nodePath.sep) ? above : above + nodePath.sep;
        const names = new Set<string>();
        for (const root of [...this.allowedPaths, ...(await this.allowedRoots())]) {
            if (root.startsWith(prefix)) names.add(root.slice(prefix.length).split(nodePath.sep)[0]);
        }
        return [...names]
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b))
            .map((name) => ({ name, type: 'directory' as const, size: 0, modified: '' }));
    }

    async list(path: string): Promise<FileEntry[]> {
        let resolved: string;
        try {
            resolved = await this.validate(path);
        } catch (err) {
            if (!(err instanceof PermissionDeniedError)) throw err;
            const toward = await this.towardRoots(path);
            if (toward.length === 0) throw err;
            return toward;
        }

        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }

        if (!stat.isDirectory()) {
            throw new NotADirectoryError(path);
        }

        const dirents = await fs.readdir(resolved, { withFileTypes: true });
        const entries: FileEntry[] = [];

        for (const d of dirents) {
            const fullPath = nodePath.join(resolved, d.name);
            let size = 0;
            let modified = '';
            let permissions: string | undefined;
            let etag: string | undefined;
            let isDir = d.isDirectory();

            try {
                const s = await fs.stat(fullPath);
                size = s.size;
                modified = s.mtime.toISOString();
                permissions = (s.mode & 0o777).toString(8);
                if (d.isSymbolicLink()) isDir = s.isDirectory();
                if (!isDir) etag = etagOfStats(s);
            } catch {
                // Entry may have been removed between readdir and stat
            }

            entries.push({
                name: d.name,
                type: isDir ? 'directory' as const : 'file' as const,
                size,
                modified,
                permissions,
                ...(etag ? { etag } : {}),
                ...(d.isSymbolicLink() ? { symlink: true } : {}),
            });
        }

        return entries.sort((a, b) => a.name.localeCompare(b.name));
    }

    async readFile(path: string): Promise<string> {
        const resolved = await this.validate(path);

        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }

        if (stat.isDirectory()) {
            throw new IsADirectoryError(path);
        }

        return fs.readFile(resolved, 'utf-8');
    }

    async writeFile(path: string, content: string | Buffer): Promise<void> {
        const resolved = await this.validate(path);

        // Ensure parent directory exists
        const dir = nodePath.dirname(resolved);
        await fs.mkdir(dir, { recursive: true });

        try {
            const stat = await fs.stat(resolved);
            if (stat.isDirectory()) {
                throw new IsADirectoryError(path);
            }
        } catch (err) {
            if (err instanceof IsADirectoryError) throw err;
            // File doesn't exist yet — that's fine
        }

        // never follow a link that appeared since the path was validated
        const handle = await fs.open(resolved, fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC | (fsSync.constants.O_NOFOLLOW ?? 0), 0o666);
        try {
            await handle.writeFile(content);
        } finally {
            await handle.close();
        }
    }

    async writeStream(path: string, content: Readable, _size: number): Promise<void> {
        const resolved = await this.validate(path);
        await fs.mkdir(nodePath.dirname(resolved), { recursive: true });
        const existing = await fs.stat(resolved).catch(() => undefined);
        if (existing?.isDirectory()) {
            content.destroy();
            throw new IsADirectoryError(path);
        }
        // Beside the target (same device, so the rename is atomic); a failed or aborted stream leaves nothing behind
        // a short name of its own, never derived from the target's (a legal 255-byte name plus a suffix would be too long for the file system)
        const temp = nodePath.join(nodePath.dirname(resolved), `.${createHash('sha1').update(`${process.hrtime.bigint()}${Math.random()}`).digest('hex').slice(0, 12)}.qdtmp`);
        try {
            await pipeline(content, fsSync.createWriteStream(temp));
            await fs.rename(temp, resolved);
        } catch (err) {
            await fs.rm(temp, { force: true }).catch(() => undefined);
            throw err;
        }
    }

    async stat(path: string): Promise<FileStat> {
        const resolved = await this.validate(path);

        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }

        return {
            name: nodePath.basename(resolved),
            type: stat.isDirectory() ? 'directory' : 'file',
            size: stat.size,
            created: stat.birthtime.toISOString(),
            modified: stat.mtime.toISOString(),
            permissions: (stat.mode & 0o777).toString(8),
            ...(stat.isDirectory() ? {} : { etag: etagOfStats(stat) }),
        };
    }

    async roots(): Promise<FileRoot[]> {
        return this.allowedPaths.map((p) => ({ path: p, name: nodePath.basename(p) || p, writable: true }));
    }

    /** The real path of `path` (links resolved, the case the volume keeps), also when the last segments do not exist yet. */
    async identityOf(path: string): Promise<string> {
        const validated = await this.validate(path);
        let existing = validated;
        const pending: string[] = [];
        for (;;) {
            try {
                const real = await new Promise<string>((resolve, reject) => fsSync.realpath.native(existing, (e, p) => (e ? reject(e) : resolve(p))));
                return pending.length > 0 ? nodePath.join(real, ...pending) : real;
            } catch {
                const parent = nodePath.dirname(existing);
                if (parent === existing) return validated;
                pending.unshift(nodePath.basename(existing));
                existing = parent;
            }
        }
    }

    async etag(path: string): Promise<string> {
        const resolved = await this.validate(path);
        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }
        if (stat.isDirectory()) throw new IsADirectoryError(path);
        return etagOfStats(stat);
    }

    async readRange(path: string, start: number, end: number): Promise<Readable> {
        const resolved = await this.validate(path);
        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }
        if (stat.isDirectory()) throw new IsADirectoryError(path);
        return fsSync.createReadStream(resolved, { start, end });
    }

    async readBytes(path: string, max: number): Promise<Buffer> {
        const resolved = await this.validate(path);
        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }
        if (stat.isDirectory()) throw new IsADirectoryError(path);
        const handle = await fs.open(resolved, 'r');
        try {
            const buffer = Buffer.alloc(Math.min(max, stat.size));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return buffer.subarray(0, bytesRead);
        } finally {
            await handle.close();
        }
    }

    async mkdir(path: string, recursive: boolean = false): Promise<void> {
        const resolved = await this.validate(path);
        await fs.mkdir(resolved, { recursive });
    }

    async remove(path: string, recursive: boolean = false): Promise<void> {
        const resolved = await this.validate(path);
        await this.assertNotAllowedRoot(resolved, path);

        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }

        if (stat.isDirectory() && !recursive) {
            throw new IsADirectoryError(path);
        }

        await fs.rm(resolved, { recursive, force: true });
    }

    async copy(src: string, dest: string): Promise<void> {
        const resolvedSrc = await this.validate(src);
        const resolvedDest = await this.validate(dest);

        try {
            await fs.access(resolvedSrc);
        } catch {
            throw new FileNotFoundError(src);
        }

        await fs.cp(resolvedSrc, resolvedDest, { recursive: true });
    }

    async move(src: string, dest: string): Promise<void> {
        const resolvedSrc = await this.validate(src);
        const resolvedDest = await this.validate(dest);
        await this.assertNotAllowedRoot(resolvedSrc, src);
        await this.assertNotAllowedRoot(resolvedDest, dest);

        try {
            await fs.access(resolvedSrc);
        } catch {
            throw new FileNotFoundError(src);
        }

        await fs.rename(resolvedSrc, resolvedDest);
    }

    async exists(path: string): Promise<boolean> {
        try {
            const resolved = await this.validate(path);
            await fs.access(resolved);
            return true;
        } catch {
            return false;
        }
    }

    async getDownloadStream(path: string): Promise<Readable> {
        const resolved = await this.validate(path);

        let stat;
        try {
            stat = await fs.stat(resolved);
        } catch {
            throw new FileNotFoundError(path);
        }

        if (stat.isDirectory()) {
            throw new IsADirectoryError(path);
        }

        return fsSync.createReadStream(resolved);
    }

    async uploadFile(path: string, content: Buffer): Promise<void> {
        await this.writeFile(path, content);
    }
}
