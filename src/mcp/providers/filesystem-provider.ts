import { IFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import { hasQdPermission } from '@qodalis/server-abstractions';
import type { QdServerAuthContext } from '../../auth/qd-server-auth';
import { BatchOutcome, FileService } from '../../filesystem/file-service';
import { describeError } from '../../filesystem/fs-errors';
import { createLogger } from '../../utils/logger';
import { QdServerPermissions as P } from '../../auth/qd-server-auth';
import { McpTool, McpToolProvider, mcpError, mcpJson, mcpObjectSchema } from '../mcp-types';

/** What providers of file usage may know about who asks (none: a server without sign-in, which sees everything). */
const callerOf = (auth: QdServerAuthContext | undefined) => (auth ? { can: (permission: string) => hasQdPermission(auth.permissions, permission) } : undefined);

export const FS_READ_DEFAULT_MAX_BYTES = 262_144;

/** The text a tool answers: a storage failure's own text (paths, SQL) is logged, not sent. */
const errorMessage = (err: unknown): string => {
    const d = describeError(err);
    if (d.status >= 500) createLogger('FileSystem').error('MCP filesystem tool failed: %s', d.detail);
    return d.message;
};

/** Reads at most `maxBytes` from the provider's download stream. */
async function readBytes(provider: IFileStorageProvider, path: string, maxBytes: number): Promise<Buffer> {
    const stream = await provider.getDownloadStream(path);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(buf);
            total += buf.length;
            if (total >= maxBytes) break;
        }
    } finally {
        (stream as { destroy?: () => void }).destroy?.();
    }
    const all = Buffer.concat(chunks);
    return all.length > maxBytes ? all.subarray(0, maxBytes) : all;
}

/** Drops an incomplete UTF-8 sequence at the end of a truncated buffer. */
function trimPartialUtf8(buf: Buffer): Buffer {
    let i = buf.length - 1;
    let continuation = 0;
    while (i >= 0 && continuation < 3 && (buf[i] & 0xc0) === 0x80) {
        i--;
        continuation++;
    }
    if (i < 0) return buf;
    const lead = buf[i];
    const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return expected > continuation + 1 ? buf.subarray(0, i) : buf;
}

/** Decodes UTF-8 text; undefined for binary content (NUL bytes or invalid UTF-8). */
function decodeText(buf: Buffer): string | undefined {
    if (buf.includes(0)) return undefined;
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
        return undefined;
    }
}

/** A batch answer: the per-item results, an error when none worked. */
function batchResult(outcome: BatchOutcome, verb: string) {
    const failed = outcome.results.filter((r) => r.error);
    const text = outcome.results.map((r) => (r.error ? `${r.from}: ${r.error} (${r.code})` : `${r.from} -> ${r.path}`)).join('\n');
    if (failed.length === outcome.results.length) return mcpError(text);
    return mcpJson({ results: outcome.results }, `${verb} ${outcome.results.length - failed.length} of ${outcome.results.length}\n${text}`);
}

/**
 * Filesystem tools over the same storage provider (and path checks) as
 * `/api/qd/fs`: `fs_list`, `fs_stat`, `fs_read`, `fs_search`, `fs_usage` (`files:read`), `fs_write` (with a precondition),
 * `fs_mkdir`, `fs_delete`, `fs_rename`, `fs_move`, `fs_copy` (`files:write`), all through the {@link FileService} of the HTTP routes.
 */
export class FilesystemMcpToolProvider implements McpToolProvider {
    readonly name = 'filesystem';

    private readonly files: FileService;

    /** `files`: the service of the filesystem API (the same limits, usage registry and rules); made from the provider when not given. */
    constructor(
        private readonly provider: IFileStorageProvider,
        files?: FileService,
    ) {
        this.files = files ?? new FileService(provider);
    }

    getTools(): McpTool[] {
        const fs = this.provider;
        const pathProp = { path: { type: 'string' as const, description: 'File or directory path' } };
        const run = async (fn: () => Promise<ReturnType<typeof mcpJson>>) => {
            try {
                return await fn();
            } catch (err) {
                return mcpError(errorMessage(err));
            }
        };
        return [
            {
                name: 'fs_list',
                description: 'List the entries of a directory',
                inputSchema: mcpObjectSchema(pathProp, ['path']),
                requiredPermissions: [P.FilesRead],
                annotations: { readOnlyHint: true },
                call: (args) =>
                    run(async () => {
                        const entries = await this.files.list(args.path as string);
                        const text = entries.map((e) => `${e.type === 'directory' ? 'd' : '-'} ${e.size}\t${e.modified}\t${e.name}`).join('\n');
                        return mcpJson({ entries }, text);
                    }),
            },
            {
                name: 'fs_stat',
                description: 'Metadata of a file or directory',
                inputSchema: mcpObjectSchema(pathProp, ['path']),
                requiredPermissions: [P.FilesRead],
                annotations: { readOnlyHint: true },
                call: (args) =>
                    run(async () => {
                        const stat = await this.files.stat(args.path as string);
                        const text = Object.entries(stat).map(([k, v]) => `${k}: ${v}`).join('\n');
                        return mcpJson({ ...stat }, text);
                    }),
            },
            {
                name: 'fs_read',
                description: 'Read a UTF-8 text file (at most maxBytes bytes)',
                inputSchema: mcpObjectSchema(
                    {
                        ...pathProp,
                        maxBytes: { type: 'integer', description: 'Maximum bytes to read', default: FS_READ_DEFAULT_MAX_BYTES },
                    },
                    ['path'],
                ),
                requiredPermissions: [P.FilesRead],
                annotations: { readOnlyHint: true },
                call: (args) =>
                    run(async () => {
                        const path = args.path as string;
                        const maxBytes = (args.maxBytes as number | undefined) ?? FS_READ_DEFAULT_MAX_BYTES;
                        if (maxBytes < 1) return mcpError('maxBytes must be at least 1');
                        const stat = await fs.stat(path);
                        if (stat.type === 'directory') return mcpError(`${path} is a directory`);
                        const raw = await readBytes(fs, path, maxBytes);
                        const truncated = stat.size > raw.length;
                        const shown = truncated ? trimPartialUtf8(raw) : raw;
                        const text = decodeText(shown);
                        if (text === undefined) return mcpError(`binary file, ${stat.size} bytes`);
                        return {
                            text: truncated ? `${text}\n[truncated: ${shown.length} of ${stat.size} bytes]` : text,
                            isError: false,
                        };
                    }),
            },
            {
                name: 'fs_write',
                description:
                    'Create or overwrite a text file. Without ifMatch and createOnly the file is overwritten; with ifMatch (the etag you read) it is written only if unchanged, with createOnly only if it does not exist',
                inputSchema: mcpObjectSchema(
                    {
                        ...pathProp,
                        content: { type: 'string', description: 'UTF-8 file content' },
                        ifMatch: { type: 'string', description: 'The etag of the file as you read it: refuse (conflict) when it changed' },
                        createOnly: { type: 'boolean', description: 'Refuse (exists) when the file already exists', default: false },
                    },
                    ['path', 'content'],
                ),
                requiredPermissions: [P.FilesWrite],
                annotations: { destructiveHint: true }, // overwrites a file: the old content is lost
                call: (args) =>
                    run(async () => {
                        const content = args.content as string;
                        const result = await this.files.write(args.path as string, Buffer.from(content, 'utf-8'), {
                            ifMatch: args.ifMatch as string | undefined,
                            ifNoneMatch: args.createOnly ? '*' : undefined,
                            unconditional: true,
                        });
                        return mcpJson({ path: args.path, bytes: result.size, etag: result.etag }, `Wrote ${result.size} bytes to ${args.path}`);
                    }),
            },
            {
                name: 'fs_mkdir',
                description: 'Create a directory (and missing parents)',
                inputSchema: mcpObjectSchema(pathProp, ['path']),
                requiredPermissions: [P.FilesWrite],
                call: (args) =>
                    run(async () => {
                        await this.files.mkdir(args.path as string);
                        return mcpJson({ path: args.path }, `Created ${args.path}`);
                    }),
            },
            {
                name: 'fs_delete',
                description: 'Delete a file or directory (recursive for non-empty directories)',
                inputSchema: mcpObjectSchema(
                    {
                        ...pathProp,
                        recursive: { type: 'boolean', description: 'Delete non-empty directories', default: false },
                        force: { type: 'boolean', description: 'Delete even a file that is used elsewhere (a site, ...)', default: false },
                    },
                    ['path'],
                ),
                requiredPermissions: [P.FilesWrite],
                annotations: { destructiveHint: true },
                call: (args, ctx) =>
                    run(async () => {
                        await this.files.remove(args.path as string, { recursive: (args.recursive as boolean | undefined) ?? false, force: (args.force as boolean | undefined) ?? false, caller: callerOf(ctx.auth) });
                        return mcpJson({ deleted: args.path }, `Deleted ${args.path}`);
                    }),
            },
            {
                name: 'fs_rename',
                description: 'Rename a file or directory inside its folder (the name has no slash); fails when the name is taken',
                inputSchema: mcpObjectSchema({ ...pathProp, name: { type: 'string', description: 'The new name' } }, ['path', 'name']),
                requiredPermissions: [P.FilesWrite],
                call: (args) =>
                    run(async () => {
                        const result = await this.files.rename(args.path as string, args.name);
                        return mcpJson({ ...result }, `Renamed to ${result.path}`);
                    }),
            },
            {
                name: 'fs_move',
                description: 'Move files or directories into a directory (per item results; a name clash fails unless overwrite)',
                inputSchema: mcpObjectSchema(
                    {
                        from: { type: 'array', items: { type: 'string' }, description: 'Paths to move' },
                        to: { type: 'string', description: 'Destination directory' },
                        overwrite: { type: 'boolean', description: 'Replace what is at the destination', default: false },
                    },
                    ['from', 'to'],
                ),
                requiredPermissions: [P.FilesWrite],
                // replacing what is at the destination loses it, as fs_write does
                classify: (args) => (args.overwrite === true ? 'destructive' : 'change'),
                call: (args) =>
                    run(async () => {
                        const outcome = await this.files.move(args.from, args.to, (args.overwrite as boolean | undefined) ?? false);
                        return batchResult(outcome, 'Moved');
                    }),
            },
            {
                name: 'fs_copy',
                description: 'Copy files or directories into a directory (per item results; a name clash gets " (2)" before the extension unless overwrite)',
                inputSchema: mcpObjectSchema(
                    {
                        from: { type: 'array', items: { type: 'string' }, description: 'Paths to copy' },
                        to: { type: 'string', description: 'Destination directory' },
                        overwrite: { type: 'boolean', description: 'Replace what is at the destination', default: false },
                    },
                    ['from', 'to'],
                ),
                requiredPermissions: [P.FilesWrite],
                // replacing what is at the destination loses it, as fs_write does
                classify: (args) => (args.overwrite === true ? 'destructive' : 'change'),
                call: (args) =>
                    run(async () => {
                        const outcome = await this.files.copy(args.from, args.to, (args.overwrite as boolean | undefined) ?? false);
                        return batchResult(outcome, 'Copied');
                    }),
            },
            {
                name: 'fs_search',
                description: 'Find files and directories by name (case-insensitive part of the name) below a directory; stops at the server limits (truncated)',
                inputSchema: mcpObjectSchema(
                    {
                        path: { type: 'string', description: 'Directory to search below' },
                        q: { type: 'string', description: 'Part of the name' },
                        limit: { type: 'integer', description: 'Most results returned', default: 100 },
                    },
                    ['path', 'q'],
                ),
                requiredPermissions: [P.FilesRead],
                annotations: { readOnlyHint: true },
                call: (args) =>
                    run(async () => {
                        const found = await this.files.search(args.path as string, args.q);
                        const limit = Math.max(1, Math.min((args.limit as number | undefined) ?? 100, 1000));
                        const items = found.items.slice(0, limit);
                        const text = items.map((e) => `${e.type === 'directory' ? 'd' : '-'} ${e.size}\t${e.path}`).join('\n');
                        return mcpJson({ items, total: found.items.length, truncated: found.truncated || found.items.length > limit }, text || 'No match');
                    }),
            },
            {
                name: 'fs_usage',
                description: 'Where files are used by other plugins (a site, ...); a directory answers for the files below it',
                inputSchema: mcpObjectSchema({ paths: { type: 'array', items: { type: 'string' }, description: 'File or directory paths' } }, ['paths']),
                requiredPermissions: [P.FilesRead],
                annotations: { readOnlyHint: true },
                call: (args, ctx) =>
                    run(async () => {
                        const result = await this.files.usages(args.paths, callerOf(ctx.auth));
                        const text = result.items.map((i) => `${i.path}: ${i.usages.length === 0 ? 'not used' : i.usages.map((u) => u.label).join('; ')}`).join('\n');
                        return mcpJson({ ...result }, text);
                    }),
            },
        ];
    }
}
