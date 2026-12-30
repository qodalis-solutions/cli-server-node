import { createReadStream, createWriteStream } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Readable } from 'stream';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import { FsApiError } from './fs-errors';

/**
 * Uploads are spooled to temporary files under the OS temp folder while they arrive (the limits are enforced on the bytes as they
 * stream) and handed to the storage as streams, so a request never sits in memory. One folder per request, always removed.
 */
export interface TempUpload {
    dir: string;
    /** Removes the folder and everything in it (also after an error or an abort); safe to call twice. */
    dispose(): Promise<void>;
}

export async function makeTempUpload(): Promise<TempUpload> {
    const dir = await mkdtemp(join(tmpdir(), 'qd-fs-'));
    let disposed = false;
    return {
        dir,
        dispose: async () => {
            if (disposed) return;
            disposed = true;
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        },
    };
}

export interface SpooledFile {
    path: string;
    size: number;
}

/** A multer storage that writes each file to the temp folder and stops the whole request when the total passes `totalLimit`. */
export class TempFileStorage implements StorageEngine {
    private total = 0;
    constructor(
        private readonly dir: string,
        private readonly totalLimit: number,
    ) {}

    _handleFile(_req: Request, file: Express.Multer.File, cb: (error?: unknown, info?: Partial<Express.Multer.File>) => void): void {
        const path = join(this.dir, randomUUID());
        const out = createWriteStream(path);
        let size = 0;
        let failed = false;
        const fail = (err: unknown): void => {
            if (failed) return;
            failed = true;
            file.stream.unpipe(out);
            file.stream.resume();
            out.destroy();
            cb(err);
        };
        file.stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            this.total += chunk.length;
            if (this.total > this.totalLimit) fail(new FsApiError(413, 'too_large', `The upload is larger than ${this.totalLimit} bytes`, { limit: this.totalLimit }));
        });
        file.stream.on('error', fail);
        out.on('error', fail);
        out.on('finish', () => {
            if (!failed) cb(null, { path, size } as Partial<Express.Multer.File>);
        });
        file.stream.pipe(out);
    }

    _removeFile(_req: Request, file: Express.Multer.File, cb: (error: Error | null) => void): void {
        rm(file.path, { force: true }).then(() => cb(null), () => cb(null));
    }
}

/** Copies the request body to a file in `dir`, failing with 413 as soon as it passes `limit` bytes. */
export function spoolBody(req: Request, dir: string, limit: number): Promise<SpooledFile> {
    const path = join(dir, randomUUID());
    return new Promise((resolve, reject) => {
        const out = createWriteStream(path);
        let size = 0;
        let done = false;
        const finish = (err?: unknown): void => {
            if (done) return;
            done = true;
            if (err) {
                req.unpipe(out);
                req.resume();
                out.destroy();
                reject(err);
            } else resolve({ path, size });
        };
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) finish(new FsApiError(413, 'too_large', `File too large: the upload limit is ${limit} bytes`, { limit }));
        });
        req.on('error', finish);
        req.on('aborted', () => finish(new FsApiError(400, 'invalid_request', 'The request was aborted')));
        out.on('error', finish);
        out.on('finish', () => finish());
        req.pipe(out);
    });
}

/** A fresh read stream of a spooled file. */
export const readSpooled = (path: string): Readable => createReadStream(path);
