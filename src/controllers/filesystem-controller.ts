import express, { Router, Request, Response, RequestHandler } from 'express';
import multer from 'multer';
import { IFileStorageProvider, mimeOf } from '@qodalis/server-plugin-filesystem';
import { hasQdPermission, pageOf, pagingOf, readPaging } from '@qodalis/server-abstractions';
import type { FileUsageCaller } from '@qodalis/server-plugin-filesystem';
import { createLogger } from '../utils/logger';

/** What providers of file usage may know about who asks: without a signed-in caller (a server without sign-in) the server's own, which sees everything. */
const usageCallerOf = (req: Request): FileUsageCaller | undefined => (req.qdServerAuth ? { can: (permission) => hasQdPermission(req.qdServerAuth!.permissions, permission) } : undefined);
import { DEFAULT_MAX_UPLOAD_BYTES, FileSystemApiOptions } from '../filesystem/filesystem-options';
import { FileService, ConflictPolicy, UploadFile, readListQuery } from '../filesystem/file-service';
import { FsApiError, describeError } from '../filesystem/fs-errors';
import { baseNameOf } from '../filesystem/paths';
import { TempFileStorage, makeTempUpload, readSpooled, spoolBody } from '../filesystem/temp-uploads';
import { readFile as readWhole } from 'fs/promises';
import type { DownloadTickets } from '../filesystem/download-tickets';
import { attachmentHeader, inlineHeadersFor, contentTypeOf, etagList, etagMatches, parseRange } from '../filesystem/http-helpers';

const logger = createLogger('FileSystem');

/** Sends any error of the services as `{ error, code, ...extra }` with its status. */
function fail(op: string, err: unknown, res: Response): void {
    const d = describeError(err);
    if (res.headersSent) {
        res.destroy();
        return;
    }
    if (d.status >= 500) logger.error('Failed to %s: %s', op, d.detail);
    else logger.warn('Failed to %s: %s', op, d.message);
    // headers set for a download (type, disposition, etag) do not belong to the error
    for (const name of ['Content-Disposition', 'Content-Length', 'Content-Range', 'ETag', 'Last-Modified', 'X-Content-Type-Options', 'Content-Security-Policy', 'Cache-Control', 'Referrer-Policy']) res.removeHeader(name);
    res.type('application/json');
    res.status(d.status).json({ error: d.message, code: d.code, ...d.extra });
}

/** Runs a body parser as a promise, so its errors (too large, malformed) reach the route's own error handling. */
function parse(parser: RequestHandler, req: Request, res: Response): Promise<void> {
    return new Promise((resolve, reject) => parser(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
}

/** A body-parser or multer error as an API error. */
function bodyError(err: unknown, limit: number): unknown {
    const e = err as { type?: string; code?: string; message?: string; status?: number };
    if (e?.type === 'entity.too.large' || e?.code === 'LIMIT_FILE_SIZE') {
        return new FsApiError(413, 'too_large', `File too large: the upload limit is ${limit} bytes`, { limit });
    }
    // busboy refuses a part header with a raw control character, which is how a file name with one arrives
    if (typeof e?.message === 'string' && /^Malformed part header/.test(e.message)) {
        return new FsApiError(400, 'invalid_name', 'Invalid name: a file name has a control character (or the part header is malformed)');
    }
    if (typeof e?.message === 'string' && /^(Unexpected end of form|Malformed|Multipart:|Missing )/.test(e.message)) {
        return new FsApiError(400, 'invalid_request', 'The multipart body is not valid');
    }
    if (e?.code === 'LIMIT_FILE_COUNT') return new FsApiError(400, 'too_many_files', 'Too many files in one upload');
    if (e?.code?.startsWith('LIMIT_') || err instanceof multer.MulterError) return new FsApiError(400, 'invalid_request', `Invalid upload: ${e?.message}`);
    if (e?.type === 'entity.parse.failed' || e?.status === 400) return new FsApiError(400, 'invalid_request', 'The request body is not valid');
    return err;
}

/** The most bytes of one multipart text field (`path`, `conflict`, `relativePath`): the others would only fill memory. */
const MAX_FIELD_BYTES = 4096;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const flag = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined || value === '') return fallback;
    return value === '1' || value === 'true' || value === true;
};

/** Writes an audit entry for a change made through the filesystem API (the caller is read from the request). */
export type FsAudit = (req: Request, event: string, details: string) => void;

/**
 * Creates an Express router that exposes filesystem operations backed by a pluggable `IFileStorageProvider`. The logic is the
 * {@link FileService}'s (shared with the MCP tools and the server commands); `service` is that instance when the host made one.
 */
export function createFilesystemRouter(provider: IFileStorageProvider, options: FileSystemApiOptions = {}, service?: FileService, tickets?: DownloadTickets, auditSink?: FsAudit): Router {
    const router = Router();
    /** One audit entry per route call that changed something; never carries file content or a ticket. */
    const audit = (req: Request, event: string, details: string): void => {
        try {
            auditSink?.(req, event, details.length > 500 ? `${details.slice(0, 497)}...` : details);
        } catch (err) {
            logger.warn('Audit of %s failed: %s', event, (err as Error).message);
        }
    };
    /** The batch items that worked, as `a, b, c (n of m)` for the audit details. */
    const worked = (results: Array<{ from: string; path?: string; error?: string }>, field: 'from' | 'path' = 'path'): string[] =>
        results.filter((r) => !r.error).map((r) => (field === 'path' ? (r.path ?? r.from) : r.from));
    const files = service ?? new FileService(provider, options);

    const initial = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    if (!Number.isFinite(initial) || initial <= 0) {
        throw new Error(`maxUploadBytes must be a positive number of bytes (got ${initial})`);
    }
    const jsonBody = express.json({ limit: '2mb' });
    const isJson = (req: Request): boolean => /^application\/json\b/i.test(req.headers['content-type'] ?? '');

    router.get('/roots', async (_req: Request, res: Response) => {
        try {
            res.json({ items: await files.roots() });
        } catch (err) {
            fail('roots', err, res);
        }
    });

    router.get('/ls', async (req: Request, res: Response) => {
        try {
            const dirPath = text(req.query.path);
            logger.debug('ls path=%s', dirPath);
            if (!dirPath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const paging = readPaging(req.query);
            const { list } = readListQuery(req.query);
            // Without `page` the answer is the one of before: every entry (dot names included) unless a filter or an order is asked for
            const entries = await files.list(dirPath, list, { hidden: !paging, order: !!paging });
            if (!paging) {
                res.json({ entries });
                return;
            }
            res.json(pageOf(entries, paging));
        } catch (err) {
            fail('ls', err, res);
        }
    });

    router.get('/cat', async (req: Request, res: Response) => {
        try {
            const filePath = text(req.query.path);
            logger.debug('cat path=%s', filePath);
            if (!filePath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const { content, etag } = await files.cat(filePath);
            res.setHeader('ETag', `"${etag}"`);
            res.json({ content });
        } catch (err) {
            fail('cat', err, res);
        }
    });

    router.get('/stat', async (req: Request, res: Response) => {
        try {
            const filePath = text(req.query.path);
            logger.debug('stat path=%s', filePath);
            if (!filePath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const stat = await files.stat(filePath);
            if (stat.etag) res.setHeader('ETag', `"${stat.etag}"`);
            res.json(stat);
        } catch (err) {
            fail('stat', err, res);
        }
    });

    /** Bodies up to this size are held in memory (and use a storage's native condition); larger ones are spooled and streamed. */
    const IN_MEMORY_WRITE_BYTES = 8 * 1024 * 1024;

    router.put('/write', async (req: Request, res: Response) => {
        const temp = await makeTempUpload();
        let reply: () => void = () => undefined;
        try {
            const filePath = text(req.query.path);
            logger.debug('write path=%s', filePath);
            if (!filePath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const limit = files.maxUploadBytes;
            const tags = (name: string): string | undefined => {
                const list = etagList(req.headers[name] as string | undefined);
                if (list.length > 1) throw new FsApiError(400, 'invalid_request', `${name} takes one value`, { field: name });
                return list[0];
            };
            const precondition = { ifMatch: tags('if-match'), ifNoneMatch: tags('if-none-match') };
            let result: { etag: string; size: number; modified: string };
            if (isJson(req)) {
                // the content is a JSON string held in memory twice: capped at the text limit, not the upload limit
                const jsonLimit = Math.min(limit, files.maxTextBytes);
                try {
                    await parse(express.json({ limit: jsonLimit + 1024 }), req, res);
                } catch (err) {
                    throw bodyError(err, jsonLimit);
                }
                const content = (req.body as { content?: unknown } | undefined)?.content;
                if (typeof content !== 'string') throw new FsApiError(400, 'invalid_request', 'Missing required field: content', { field: 'content' });
                const bytes = Buffer.from(content, 'utf-8');
                if (bytes.length > jsonLimit) throw new FsApiError(413, 'too_large', `File too large: a JSON write takes at most ${jsonLimit} bytes`, { limit: jsonLimit });
                result = await files.write(filePath, bytes, precondition);
            } else {
                const declared = Number(req.headers['content-length']);
                if (Number.isFinite(declared) && declared > limit) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${limit} bytes`, { limit });
                // Checked before the body is read, so a refused request does not upload
                if (precondition.ifMatch === undefined && precondition.ifNoneMatch === undefined) {
                    throw new FsApiError(428, 'precondition_required', 'Send If-Match with the etag you read, or If-None-Match: * to create a file');
                }
                const spooled = await spoolBody(req, temp.dir, limit);
                result =
                    spooled.size <= IN_MEMORY_WRITE_BYTES
                        ? await files.write(filePath, await readWhole(spooled.path), precondition)
                        : await files.writeStreamed(filePath, { size: spooled.size, stream: () => readSpooled(spooled.path) }, precondition);
            }
            audit(req, 'fs.write', `${filePath} (${result.size} bytes)`);
            reply = () => {
                res.setHeader('ETag', `"${result.etag}"`);
                res.json(result);
            };
        } catch (err) {
            reply = () => fail('write', err, res);
        } finally {
            // The temporary files are gone before the caller hears back
            await temp.dispose();
        }
        reply();
    });

    router.get('/download', async (req: Request, res: Response) => {
        let stream: NodeJS.ReadableStream | undefined;
        try {
            const filePath = text(req.query.path);
            logger.debug('download path=%s', filePath);
            if (!filePath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const ticketed = typeof req.query.ticket === 'string' && req.query.ticket !== '';
            // checked before the file is looked up: a refused request touches no file (also on a server without sign-in)
            if (ticketed && (req.query.inline === '1') === (req.query.attachment === '1')) {
                throw new FsApiError(400, 'invalid_request', 'A download ticket needs exactly one of inline=1 or attachment=1');
            }
            const stat = await files.statFile(filePath);
            const etag = stat.etag!;
            const quoted = `"${etag}"`;
            const modified = new Date(stat.modified);
            const lastModified = Number.isNaN(modified.getTime()) ? undefined : modified.toUTCString();
            const filename = baseNameOf(filePath) || 'download';
            res.setHeader('ETag', quoted);
            res.setHeader('Accept-Ranges', 'bytes');
            if (lastModified) res.setHeader('Last-Modified', lastModified);
            res.setHeader('Content-Type', contentTypeOf(stat.mime ?? mimeOf(filename)));
            const mime = stat.mime ?? mimeOf(filename);
            // `attachment=1` forces a download even when `inline=1` is also sent on a signed-in request
            if (req.query.inline === '1' && req.query.attachment !== '1') {
                for (const [name, value] of Object.entries(inlineHeadersFor(mime))) res.setHeader(name, value);
            } else {
                res.setHeader('Content-Disposition', attachmentHeader(filename));
            }
            // Loaded through a ticket URL (an <img>, <video>, PDF viewer, a plain link): cacheable for the ticket's life, never leaks the URL
            if (ticketed) {
                res.setHeader('Cache-Control', 'private, max-age=300');
                res.setHeader('Referrer-Policy', 'no-referrer');
            }

            const noneMatch = req.headers['if-none-match'];
            if (typeof noneMatch === 'string' && etagMatches(noneMatch, etag)) {
                res.status(304).end();
                return;
            }

            let rangeHeader = req.headers.range;
            const ifRange = req.headers['if-range'];
            // If-Range: the range applies only while the file is the one the caller has (a strong etag, or the exact Last-Modified)
            if (rangeHeader !== undefined && typeof ifRange === 'string' && ifRange !== quoted && ifRange !== lastModified) rangeHeader = undefined;
            const range = parseRange(rangeHeader, stat.size);
            if (range.kind === 'unsatisfiable') {
                res.removeHeader('Content-Disposition');
                res.removeHeader('Content-Type');
                res.setHeader('Content-Range', `bytes */${stat.size}`);
                res.status(416).json({ error: 'Range not satisfiable', code: 'range_not_satisfiable' });
                return;
            }
            if (range.kind === 'range') {
                stream = await files.ops.readRange(filePath, range.start, range.end);
                res.status(206);
                res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
                res.setHeader('Content-Length', String(range.end - range.start + 1));
            } else {
                stream = await files.provider.getDownloadStream(filePath);
                res.setHeader('Content-Length', String(stat.size));
            }
            const source = stream;
            source.on('error', (e) => {
                logger.error('Download of %s failed: %s', filePath, (e as Error).message);
                res.destroy();
            });
            res.on('close', () => (source as { destroy?: () => void }).destroy?.());
            source.pipe(res);
        } catch (err) {
            (stream as { destroy?: () => void } | undefined)?.destroy?.();
            fail('download', err, res);
        }
    });

    /** `POST /upload`: one file (the form of before) or several, optionally with `relativePath` and `conflict`. */
    router.post('/upload', async (req: Request, res: Response) => {
        // Files are spooled here while they arrive (limits enforced on the stream) and always removed, aborted or not
        const temp = await makeTempUpload();
        res.on('close', () => void temp.dispose());
        let reply: () => void = () => undefined;
        try {
            const limit = files.maxUploadBytes;
            const total = files.maxUploadTotalBytes;
            const declared = Number(req.headers['content-length']);
            if (Number.isFinite(declared) && declared > total + 1024 * 1024) {
                throw new FsApiError(413, 'too_large', `The upload is larger than ${total} bytes`, { limit: total });
            }
            // One byte of headroom: busboy may flag a file of exactly `fileSize` bytes as truncated depending on chunk boundaries;
            // the exact limit is checked below.
            const parser = multer({ storage: new TempFileStorage(temp.dir, total), limits: { fileSize: limit + 1, fieldSize: MAX_FIELD_BYTES, files: files.maxUploadFiles, fields: files.maxUploadFiles * 2 + 10 } }).array('file', files.maxUploadFiles);
            try {
                await parse(parser, req, res);
            } catch (err) {
                throw bodyError(err, limit);
            }
            const parts = (req.files as Express.Multer.File[] | undefined) ?? [];
            const body = (req.body ?? {}) as Record<string, unknown>;
            const target = text(body.path) ?? text(req.query.path);
            logger.debug('upload path=%s files=%d', target, parts.length);
            if (!target) throw new FsApiError(400, 'invalid_request', 'Missing required field: path', { field: 'path' });
            if (parts.length === 0) throw new FsApiError(400, 'invalid_request', 'Missing required file upload');
            const tooBig = parts.find((p) => p.size > limit);
            if (tooBig) throw new FsApiError(413, 'too_large', `File too large: the upload limit is ${limit} bytes`, { limit });

            const conflictValue = text(body.conflict) ?? text(req.query.conflict);
            const relative = body.relativePath === undefined ? [] : Array.isArray(body.relativePath) ? body.relativePath : [body.relativePath];
            if (conflictValue === undefined && relative.length === 0 && parts.length === 1) {
                // the form of before: `path` is the file's own path
                const single = await files.uploadAt(target, { size: parts[0].size, stream: () => readSpooled(parts[0].path) });
                audit(req, 'fs.upload', `${target} (${parts[0].size} bytes)`);
                reply = () => res.json(single);
                return;
            }
            if (conflictValue !== undefined && !['fail', 'replace', 'rename'].includes(conflictValue)) {
                throw new FsApiError(400, 'invalid_request', 'conflict must be one of fail, replace, rename', { field: 'conflict' });
            }
            if (relative.length > 0 && (relative.length !== parts.length || !relative.every((r) => typeof r === 'string'))) {
                throw new FsApiError(400, 'invalid_request', 'relativePath must be given once for every file, in the order of the files', { field: 'relativePath' });
            }
            const uploads: UploadFile[] = parts.map((p, i) => ({
                name: p.originalname,
                relativePath: relative.length > 0 ? (relative[i] as string) : undefined,
                size: p.size,
                stream: () => readSpooled(p.path),
            }));
            const outcome = await files.upload(target, uploads, (conflictValue ?? 'fail') as ConflictPolicy);
            const stored = worked(outcome.results);
            if (stored.length > 0) audit(req, 'fs.upload', `${stored.length} of ${outcome.results.length} files into ${target}: ${stored.join(', ')}`);
            reply = () => res.status(outcome.status).json({ results: outcome.results });
        } catch (err) {
            reply = () => fail('upload', err, res);
        } finally {
            await temp.dispose();
            reply();
        }
    });

    router.post('/mkdir', jsonBody, async (req: Request, res: Response) => {
        try {
            const dirPath = text(req.body?.path);
            logger.debug('mkdir path=%s', dirPath);
            if (!dirPath) throw new FsApiError(400, 'invalid_request', 'Missing required field: path', { field: 'path' });
            await files.mkdir(dirPath);
            audit(req, 'fs.mkdir', dirPath);
            res.json({ path: dirPath });
        } catch (err) {
            fail('mkdir', err, res);
        }
    });

    router.post('/rename', jsonBody, async (req: Request, res: Response) => {
        try {
            const path = text(req.body?.path);
            if (!path) throw new FsApiError(400, 'invalid_request', 'Missing required field: path', { field: 'path' });
            if (typeof req.body?.name !== 'string') throw new FsApiError(400, 'invalid_request', 'Missing required field: name', { field: 'name' });
            const renamed = await files.rename(path, req.body.name);
            audit(req, 'fs.rename', `${path} -> ${renamed.path}`);
            res.json(renamed);
        } catch (err) {
            fail('rename', err, res);
        }
    });

    router.post('/move', jsonBody, async (req: Request, res: Response) => {
        try {
            const outcome = await files.move(req.body?.from, req.body?.to, flag(req.body?.overwrite, false));
            const done = worked(outcome.results);
            if (done.length > 0) audit(req, 'fs.move', `${done.length} of ${outcome.results.length} into ${req.body?.to}: ${worked(outcome.results, 'from').join(', ')}`);
            res.status(outcome.status).json({ results: outcome.results });
        } catch (err) {
            fail('move', err, res);
        }
    });

    router.post('/copy', jsonBody, async (req: Request, res: Response) => {
        try {
            const outcome = await files.copy(req.body?.from, req.body?.to, flag(req.body?.overwrite, false));
            const done = worked(outcome.results);
            if (done.length > 0) audit(req, 'fs.copy', `${done.length} of ${outcome.results.length} into ${req.body?.to}: ${worked(outcome.results, 'from').join(', ')}`);
            res.status(outcome.status).json({ results: outcome.results });
        } catch (err) {
            fail('copy', err, res);
        }
    });

    router.post('/zip', jsonBody, async (req: Request, res: Response) => {
        try {
            const plan = await files.planZip(req.body?.paths, req.body?.name);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', attachmentHeader(plan.name));
            res.setHeader('Cache-Control', 'no-store');
            const stream = files.zip(plan);
            stream.on('error', (e) => {
                logger.error('Zip failed: %s', e.message);
                res.destroy();
            });
            res.on('close', () => stream.destroy());
            stream.pipe(res);
        } catch (err) {
            fail('zip', err, res);
        }
    });

    router.get('/search', async (req: Request, res: Response) => {
        try {
            const root = text(req.query.path);
            if (!root) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const paging = pagingOf(req.query);
            const found = await files.search(root, req.query.q);
            res.json({ ...pageOf(found.items, paging), truncated: found.truncated });
        } catch (err) {
            fail('search', err, res);
        }
    });

    router.post('/ticket', async (req: Request, res: Response) => {
        try {
            res.json(tickets ? await tickets.issue(req.qdServerAuth) : { ticket: '', expiresIn: 0 });
        } catch (err) {
            fail('ticket', err, res);
        }
    });

    router.post('/usage', jsonBody, async (req: Request, res: Response) => {
        try {
            res.json(await files.usages(req.body?.paths, usageCallerOf(req)));
        } catch (err) {
            fail('usage', err, res);
        }
    });

    router.delete('/rm', async (req: Request, res: Response) => {
        try {
            const targetPath = text(req.query.path);
            logger.debug('rm path=%s', targetPath);
            if (!targetPath) throw new FsApiError(400, 'invalid_request', 'Missing required query parameter: path', { field: 'path' });
            const result = await files.remove(targetPath, { recursive: flag(req.query.recursive, true), force: flag(req.query.force, false), caller: usageCallerOf(req) });
            audit(req, 'fs.delete', targetPath);
            res.json({ deleted: targetPath, ...(result.warning ? { warning: result.warning } : {}) });
        } catch (err) {
            fail('rm', err, res);
        }
    });

    router.post('/rm', jsonBody, async (req: Request, res: Response) => {
        try {
            const outcome = await files.removeMany(req.body?.paths, { recursive: flag(req.body?.recursive, true), force: flag(req.body?.force, false), caller: usageCallerOf(req) });
            const removed = worked(outcome.results, 'from');
            if (removed.length > 0) audit(req, 'fs.delete', `${removed.length} of ${outcome.results.length}: ${removed.join(', ')}`);
            res.status(outcome.status).json({ results: outcome.results });
        } catch (err) {
            fail('rm', err, res);
        }
    });

    return router;
}
