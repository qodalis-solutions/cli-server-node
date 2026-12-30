/**
 * Shared pieces of the filesystem API contract tests (`fs-contract*.test.ts`): the storages the cases run on, an app around the
 * router, a zip reader and request helpers. The cases and their ids are listed in `plugins/filesystem/CONTRACT.md`.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { crc32 } from 'zlib';
import express from 'express';
import request from 'supertest';
import {
    FileUsageRegistry,
    IFileStorageProvider,
    InMemoryFileStorageProvider,
    OsFileStorageProvider,
    readOnlyFileStorage,
} from '@qodalis/server-plugin-filesystem';
import { createFilesystemRouter } from '../controllers/filesystem-controller';
import { FileService } from '../filesystem/file-service';
import type { FileSystemApiOptions } from '../filesystem/filesystem-options';

export type StorageKind = 'os' | 'in-memory' | 'json' | 'sqlite' | 'read-only';

export interface Harness {
    kind: StorageKind;
    provider: IFileStorageProvider;
    /** The folder the cases work in (`''` is the root `/` of a virtual storage). */
    base: string;
    /** `base` + `/` + rel. */
    p(rel?: string): string;
    /** Creates a file (and its folders) straight in the storage. */
    put(rel: string, content: string | Buffer): Promise<void>;
    /** The real folder (OS only). */
    dir?: string;
    cleanup(): void;
}

let sqliteAvailable: boolean | undefined;
export async function sqliteWorks(): Promise<boolean> {
    if (sqliteAvailable === undefined) {
        try {
            const { SqliteFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-sqlite');
            new SqliteFileStorageProvider({ dbPath: ':memory:' });
            sqliteAvailable = true;
        } catch {
            sqliteAvailable = false;
        }
    }
    return sqliteAvailable;
}

/** Storages that run without an external service. `read-only` is the in-memory one behind `readOnlyFileStorage`. */
export const WRITABLE_KINDS: StorageKind[] = ['os', 'in-memory', 'json', 'sqlite'];
export const ALL_KINDS: StorageKind[] = [...WRITABLE_KINDS, 'read-only'];

export async function makeHarness(kind: StorageKind): Promise<Harness> {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qd-fs-contract-')));
    let provider: IFileStorageProvider;
    let base = '';
    let seed: IFileStorageProvider;
    const cleanups: Array<() => void> = [() => fs.rmSync(tmp, { recursive: true, force: true })];
    if (kind === 'os') {
        const root = path.join(tmp, 'root');
        fs.mkdirSync(root);
        provider = seed = new OsFileStorageProvider({ allowedPaths: [root] });
        base = root;
    } else if (kind === 'json') {
        const { JsonFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-json');
        provider = seed = new JsonFileStorageProvider({ filePath: path.join(tmp, 'fs.json') });
    } else if (kind === 'sqlite') {
        const { SqliteFileStorageProvider } = await import('@qodalis/server-plugin-filesystem-sqlite');
        provider = seed = new SqliteFileStorageProvider({ dbPath: ':memory:' });
    } else {
        seed = new InMemoryFileStorageProvider();
        provider = kind === 'read-only' ? readOnlyFileStorage(seed) : seed;
    }
    const p = (rel = ''): string => (rel === '' ? base || '/' : `${base}/${rel}`);
    return {
        kind,
        provider,
        base,
        p,
        put: async (rel, content) => {
            const full = p(rel);
            await seed.mkdir(full.slice(0, full.lastIndexOf('/')) || '/', true);
            await seed.writeFile(full, content);
        },
        dir: kind === 'os' ? base : undefined,
        cleanup: () => cleanups.forEach((c) => c()),
    };
}

export interface AppHandle {
    app: express.Express;
    service: FileService;
    registry: FileUsageRegistry;
}

/** An app with the router of `harness` at `/fs` (and the JSON parser a real server has). */
export function appFor(harness: Harness, options: FileSystemApiOptions = {}, registry = new FileUsageRegistry()): AppHandle {
    const app = express();
    app.use(express.json());
    const service = new FileService(harness.provider, options, registry);
    app.use('/fs', createFilesystemRouter(harness.provider, options, service));
    return { app, service, registry };
}

/** Collects a response body as a Buffer. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const binary = (res: any, cb: (err: Error | null, body: Buffer) => void): void => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** GET with the body as a Buffer. */
export function getBytes(app: express.Express, url: string, headers: Record<string, string> = {}) {
    return request(app).get(url).set(headers).buffer(true).parse(binary);
}

/** The files of a zip (stored entries only, as the API writes them): name -> content; checks sizes and CRC-32. */
export function readZip(buf: Buffer): Map<string, Buffer | null> {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) throw new Error('not a zip: no end of central directory');
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    const files = new Map<string, Buffer | null>();
    for (let i = 0; i < count; i++) {
        if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('bad central directory');
        const method = buf.readUInt16LE(at + 10);
        const crc = buf.readUInt32LE(at + 16);
        const size = buf.readUInt32LE(at + 20);
        const nameLength = buf.readUInt16LE(at + 28);
        const extraLength = buf.readUInt16LE(at + 30);
        const commentLength = buf.readUInt16LE(at + 32);
        const local = buf.readUInt32LE(at + 42);
        const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf-8');
        if (method !== 0) throw new Error('only stored entries are expected');
        if (name.endsWith('/')) {
            files.set(name, null);
        } else {
            const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
            const data = buf.subarray(start, start + size);
            if (crc32(data) !== crc) throw new Error(`bad CRC of ${name}`);
            files.set(name, Buffer.from(data));
        }
        at += 46 + nameLength + extraLength + commentLength;
    }
    return files;
}
