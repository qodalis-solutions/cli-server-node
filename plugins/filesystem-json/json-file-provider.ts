import * as fs from 'fs';
import * as nodePath from 'path';
import { Readable } from 'stream';
import { isUtf8 } from 'buffer';
import {
    IFileStorageProvider,
    FileEntry,
    FileStat,
    FileNotFoundError,
    FileExistsError,
    NotADirectoryError,
    IsADirectoryError,
    WriteConflictError,
    type WriteCondition,
} from '@qodalis/server-plugin-filesystem';
import { QD_INSTALLED_PLUGIN } from '@qodalis/server-plugin-filesystem';
import { filesystemJsonInstalledPlugin } from './package-info';

/** Configuration for the JSON-backed file storage provider. */
export interface JsonFileProviderOptions {
    /** Path to the JSON file that persists the virtual filesystem tree. */
    filePath: string;
}

interface FileNode {
    name: string;
    type: 'file' | 'directory';
    /** The text, or the bytes in base64 when `encoding` says so (content that is not UTF-8, e.g. a picture). */
    content?: string;
    encoding?: 'base64';
    children?: FileNode[];
    createdAt: string;
    modifiedAt: string;
    size: number;
    permissions: string;
    /** Files: the change counter this file got when its content last changed (unique in the storage, so it is the etag). */
    rev?: number;
}

function createDirNode(name: string): FileNode {
    const now = new Date().toISOString();
    return {
        name,
        type: 'directory',
        children: [],
        createdAt: now,
        modifiedAt: now,
        size: 0,
        permissions: '755',
    };
}

/** The content and encoding to store for these bytes: text as text, anything else as base64. */
function encodeContent(bytes: Buffer): { content: string; encoding?: 'base64' } {
    return isUtf8(bytes) ? { content: bytes.toString('utf-8') } : { content: bytes.toString('base64'), encoding: 'base64' };
}

/** The bytes of a file node. */
function bytesOf(node: FileNode): Buffer {
    const content = node.content ?? '';
    return node.encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8');
}

function createFileNode(name: string, content: Buffer): FileNode {
    const now = new Date().toISOString();
    return {
        name,
        type: 'file',
        ...encodeContent(content),
        createdAt: now,
        modifiedAt: now,
        size: content.length,
        permissions: '644',
    };
}

/** The etag of a file node: the storage's generation and its change counter, raised by every write. */
function etagOfNode(node: FileNode, generation: string): string {
    return `${generation}-${(node.rev ?? 0).toString(16)}`;
}

/**
 * File storage provider that persists a virtual filesystem tree to a single JSON file.
 * The entire tree is loaded on construction and flushed to disk after every mutation.
 */
export class JsonFileStorageProvider implements IFileStorageProvider {
    /** The package this class belongs to, listed among the server's installed plugins. */
    static readonly [QD_INSTALLED_PLUGIN] = filesystemJsonInstalledPlugin;

    readonly name = 'json-file';

    private root: FileNode;
    private readonly filePath: string;
    /** The last change counter handed out; saved with the tree, so an etag is never used twice (not even by a file that was deleted). */
    private counter = 0;
    /** Made when the storage is created and saved with the tree: a storage made again (its file deleted, corrupt) restarts the counter, the generation keeps its etags apart from the old ones. */
    private generation = '';

    constructor(options: JsonFileProviderOptions) {
        this.filePath = nodePath.resolve(options.filePath);
        this.root = this.load();
        const numbered = this.numberFiles(this.root);
        if (numbered || this.makeGeneration()) this.save();
    }

    /** Gives every file without a counter one (a tree saved before counters existed); true when it did. */
    private numberFiles(node: FileNode): boolean {
        let changed = false;
        if (node.type === 'file' && node.rev === undefined) {
            node.rev = ++this.counter;
            changed = true;
        }
        for (const child of node.children ?? []) changed = this.numberFiles(child) || changed;
        return changed;
    }

    private load(): FileNode {
        try {
            if (fs.existsSync(this.filePath)) {
                const raw = fs.readFileSync(this.filePath, 'utf-8');
                const data = JSON.parse(raw);
                this.counter = Number.isSafeInteger(data.counter) ? data.counter : 0;
                if (typeof data.generation === 'string' && /^[0-9a-f]{4,20}$/.test(data.generation)) this.generation = data.generation;
                const root: FileNode = data.root ?? createDirNode('');
                // never below the highest counter on a file (a tree edited by hand, or saved by an older release)
                this.counter = Math.max(this.counter, this.highestRev(root));
                return root;
            }
        } catch {
            // If file is corrupt or unreadable, start fresh
        }
        return createDirNode('');
    }

    /** True when this start made the generation (a new storage, or a file saved before generations existed). */
    private makeGeneration(): boolean {
        if (this.generation) return false;
        this.generation = Date.now().toString(16) + Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
        return true;
    }

    private highestRev(node: FileNode): number {
        return Math.max(node.rev ?? 0, ...(node.children ?? []).map((c) => this.highestRev(c)));
    }

    private save(): void {
        const dir = nodePath.dirname(this.filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(this.filePath, JSON.stringify({ generation: this.generation, counter: this.counter, root: this.root }, null, 2), 'utf-8');
    }

    private normalizePath(p: string): string {
        let normalized = p.replace(/\/+/g, '/').replace(/\/+$/, '');
        if (!normalized.startsWith('/')) {
            normalized = '/' + normalized;
        }
        if (normalized === '') {
            normalized = '/';
        }
        return normalized;
    }

    private getParentAndName(p: string): { parentPath: string; name: string } {
        const normalized = this.normalizePath(p);
        if (normalized === '/') {
            return { parentPath: '/', name: '' };
        }
        const lastSlash = normalized.lastIndexOf('/');
        const parentPath = normalized.substring(0, lastSlash) || '/';
        const name = normalized.substring(lastSlash + 1);
        return { parentPath, name };
    }

    private findChild(node: FileNode, name: string): FileNode | undefined {
        if (!node.children) return undefined;
        return node.children.find((c) => c.name === name);
    }

    private resolve(p: string): FileNode | undefined {
        const normalized = this.normalizePath(p);
        if (normalized === '/') {
            return this.root;
        }

        const parts = normalized.split('/').filter(Boolean);
        let current = this.root;

        for (const part of parts) {
            if (current.type !== 'directory' || !current.children) {
                return undefined;
            }
            const child = this.findChild(current, part);
            if (!child) {
                return undefined;
            }
            current = child;
        }

        return current;
    }

    private addChild(parent: FileNode, child: FileNode): void {
        if (!parent.children) {
            parent.children = [];
        }
        parent.children.push(child);
    }

    private removeChild(parent: FileNode, name: string): void {
        if (!parent.children) return;
        parent.children = parent.children.filter((c) => c.name !== name);
    }

    private cloneNode(node: FileNode, keepRev = false): FileNode {
        const clone: FileNode = {
            name: node.name,
            type: node.type,
            createdAt: node.createdAt,
            modifiedAt: node.modifiedAt,
            size: node.size,
            permissions: node.permissions,
        };

        if (node.type === 'file') {
            clone.content = node.content;
            if (node.encoding) clone.encoding = node.encoding;
            clone.rev = keepRev && node.rev !== undefined ? node.rev : ++this.counter;
        } else if (node.children) {
            clone.children = node.children.map((c) => this.cloneNode(c, keepRev));
        }

        return clone;
    }

    async list(path: string): Promise<FileEntry[]> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);

        if (!node) {
            throw new FileNotFoundError(normalized);
        }

        if (node.type !== 'directory') {
            throw new NotADirectoryError(normalized);
        }

        const entries: FileEntry[] = [];
        if (node.children) {
            for (const child of node.children) {
                entries.push({
                    name: child.name,
                    type: child.type,
                    size: child.size,
                    modified: child.modifiedAt,
                    permissions: child.permissions,
                    ...(child.type === 'file' ? { etag: etagOfNode(child, this.generation) } : {}),
                });
            }
        }

        return entries.sort((a, b) => a.name.localeCompare(b.name));
    }

    async readFile(path: string): Promise<string> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);

        if (!node) {
            throw new FileNotFoundError(normalized);
        }

        if (node.type === 'directory') {
            throw new IsADirectoryError(normalized);
        }

        return bytesOf(node).toString('utf-8');
    }

    async writeFile(path: string, content: string | Buffer): Promise<void> {
        const normalized = this.normalizePath(path);
        const { parentPath, name } = this.getParentAndName(normalized);

        const parent = this.resolve(parentPath);
        if (!parent) {
            throw new FileNotFoundError(parentPath);
        }

        if (parent.type !== 'directory') {
            throw new NotADirectoryError(parentPath);
        }

        const bytes = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
        const existing = this.findChild(parent, name);

        if (existing) {
            if (existing.type === 'directory') {
                throw new IsADirectoryError(normalized);
            }
            const stored = encodeContent(bytes);
            existing.content = stored.content;
            if (stored.encoding) existing.encoding = stored.encoding;
            else delete existing.encoding;
            existing.size = bytes.length;
            existing.modifiedAt = new Date().toISOString();
            existing.rev = ++this.counter;
        } else {
            const created = createFileNode(name, bytes);
            created.rev = ++this.counter;
            this.addChild(parent, created);
        }

        this.save();
    }

    async stat(path: string): Promise<FileStat> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);

        if (!node) {
            throw new FileNotFoundError(normalized);
        }

        return {
            name: node.name,
            type: node.type,
            size: node.size,
            created: node.createdAt,
            modified: node.modifiedAt,
            permissions: node.permissions,
            ...(node.type === 'file' ? { etag: etagOfNode(node, this.generation) } : {}),
        };
    }

    async etag(path: string): Promise<string> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);
        if (!node) throw new FileNotFoundError(normalized);
        if (node.type === 'directory') throw new IsADirectoryError(normalized);
        return etagOfNode(node, this.generation);
    }

    /** The condition is checked and the file written without an await in between, so no other write comes between them. */
    async writeFileIf(path: string, content: Buffer, condition: WriteCondition): Promise<{ etag: string }> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);
        if (node && node.type === 'directory') throw new IsADirectoryError(normalized);
        const current = node ? etagOfNode(node, this.generation) : null;
        if (condition.ifNoneMatch === '*' && current !== null) throw new FileExistsError(normalized);
        if (condition.ifMatch !== undefined && (current === null || current !== condition.ifMatch)) throw new WriteConflictError(normalized, current);
        await this.writeFile(normalized, content);
        return { etag: etagOfNode(this.resolve(normalized)!, this.generation) };
    }

    async mkdir(path: string, recursive: boolean = false): Promise<void> {
        const normalized = this.normalizePath(path);

        if (recursive) {
            const parts = normalized.split('/').filter(Boolean);
            let current = this.root;

            for (const part of parts) {
                if (current.type !== 'directory') {
                    throw new NotADirectoryError(part);
                }

                let child = this.findChild(current, part);
                if (!child) {
                    child = createDirNode(part);
                    this.addChild(current, child);
                } else if (child.type !== 'directory') {
                    throw new FileExistsError(part);
                }
                current = child;
            }
        } else {
            const { parentPath, name } = this.getParentAndName(normalized);
            const parent = this.resolve(parentPath);

            if (!parent) {
                throw new FileNotFoundError(parentPath);
            }

            if (parent.type !== 'directory') {
                throw new NotADirectoryError(parentPath);
            }

            if (this.findChild(parent, name)) {
                throw new FileExistsError(normalized);
            }

            this.addChild(parent, createDirNode(name));
        }

        this.save();
    }

    async remove(path: string, recursive: boolean = false): Promise<void> {
        const normalized = this.normalizePath(path);
        const { parentPath, name } = this.getParentAndName(normalized);

        const node = this.resolve(normalized);
        if (!node) {
            throw new FileNotFoundError(normalized);
        }

        if (node.type === 'directory' && !recursive) {
            throw new IsADirectoryError(normalized);
        }

        const parent = this.resolve(parentPath);
        if (parent && parent.children) {
            this.removeChild(parent, name);
        }

        this.save();
    }

    async copy(src: string, dest: string): Promise<void> {
        await this.copyNode(src, dest, false);
    }

    /** `keepRev`: a move keeps each file's revision (its etag); a copy is a new file. */
    private async copyNode(src: string, dest: string, keepRev: boolean): Promise<void> {
        const normalizedSrc = this.normalizePath(src);
        const normalizedDest = this.normalizePath(dest);

        const srcNode = this.resolve(normalizedSrc);
        if (!srcNode) {
            throw new FileNotFoundError(normalizedSrc);
        }

        const { parentPath, name } = this.getParentAndName(normalizedDest);
        const destParent = this.resolve(parentPath);

        if (!destParent) {
            throw new FileNotFoundError(parentPath);
        }

        if (destParent.type !== 'directory') {
            throw new NotADirectoryError(parentPath);
        }

        const cloned = this.cloneNode(srcNode, keepRev);
        cloned.name = name;

        // Replace existing child with same name, or add new
        this.removeChild(destParent, name);
        this.addChild(destParent, cloned);

        this.save();
    }

    async move(src: string, dest: string): Promise<void> {
        await this.copyNode(src, dest, true);
        await this.remove(src, true);
    }

    async exists(path: string): Promise<boolean> {
        const normalized = this.normalizePath(path);
        return this.resolve(normalized) !== undefined;
    }

    async getDownloadStream(path: string): Promise<Readable> {
        const normalized = this.normalizePath(path);
        const node = this.resolve(normalized);

        if (!node) {
            throw new FileNotFoundError(normalized);
        }

        if (node.type === 'directory') {
            throw new IsADirectoryError(normalized);
        }

        return Readable.from(bytesOf(node));
    }

    async uploadFile(path: string, content: Buffer): Promise<void> {
        await this.writeFile(path, content);
    }
}
