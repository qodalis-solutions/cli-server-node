import { FlowStepError, hasQdPermission, type FlowStepType } from '@qodalis/server-abstractions';
import type { IFileStorageProvider } from './i-file-storage-provider';

/** The most a `filesystem.read` returns. */
export const MAX_READ_BYTES = 1024 * 1024;
/** The most a `filesystem.write` writes. */
export const MAX_WRITE_BYTES = 10 * 1024 * 1024;

const encodingOf = (value: unknown): 'utf8' | 'base64' => {
    if (value === undefined || value === null || value === '' || value === 'utf8') return 'utf8';
    if (value === 'base64') return 'base64';
    throw new FlowStepError('config_error', 'encoding must be utf8 or base64');
};

function needs(ctx: { caller: { permissions?: string[] } }, permission: string): void {
    if (!hasQdPermission(ctx.caller.permissions, permission)) throw new FlowStepError('permission_denied', `needs ${permission}`);
}

/** A storage failure as a step failure: the provider's path rules (outside the allowed folders, read-only storage) are `permission_denied`. */
function failure(err: unknown): FlowStepError {
    const message = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
    const name = (err as { name?: string })?.name;
    if (name === 'PermissionDeniedError' || status === 403 || /access denied|read-only|read only/i.test(message)) return new FlowStepError('permission_denied', message);
    if (name === 'FileNotFoundError' || status === 404 || /not found|ENOENT/i.test(message)) return new FlowStepError('step_error', message, { code: 'not_found' });
    return new FlowStepError('step_error', message);
}

/**
 * The flow steps `filesystem.read` and `filesystem.write`, shared with the flows plugin as the service `flows.steps:filesystem`: they go
 * through the server's file storage, so its own path rules (allowed folders, read-only storage) apply as for the API.
 */
export function createFilesystemFlowSteps(
    storage: IFileStorageProvider,
    /** Writes through the server's file service (name rules, canonical paths, usage hooks); without it the step writes to the storage itself. */
    writer?: (path: string, bytes: Buffer, overwrite: boolean) => Promise<void>,
): FlowStepType[] {
    return [
        {
            type: 'filesystem.read',
            title: 'Read a file',
            group: 'Files',
            icon: '📄',
            description: 'Reads a file of the server\'s file storage (at most 1 MB). The storage\'s own path rules apply.',
            ports: ['out'],
            requiredPermissions: ['files:read'],
            configSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', title: 'Path' },
                    encoding: { type: 'string', title: 'Encoding', enum: ['utf8', 'base64'], default: 'utf8', description: 'base64 for binary files' },
                },
                required: ['path'],
            },
            outputSchema: { type: 'object', properties: { content: { type: 'string' }, size: { type: 'integer' } } },
            async execute(ctx) {
                needs(ctx, 'files:read');
                const path = String(ctx.config.path ?? '');
                const encoding = encodingOf(ctx.config.encoding);
                try {
                    const stat = await storage.stat(path);
                    if (stat.type === 'directory') throw new FlowStepError('config_error', `${path} is a directory`);
                    if (stat.size > MAX_READ_BYTES) throw new FlowStepError('step_error', `the file is ${stat.size} bytes: at most ${MAX_READ_BYTES} can be read`);
                    const stream = await storage.getDownloadStream(path);
                    const chunks: Buffer[] = [];
                    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    const bytes = Buffer.concat(chunks);
                    return { port: 'out', output: { content: bytes.toString(encoding), size: bytes.length } };
                } catch (err) {
                    if (err instanceof FlowStepError) throw err;
                    throw failure(err);
                }
            },
        },
        {
            type: 'filesystem.write',
            title: 'Write a file',
            group: 'Files',
            icon: '💾',
            description: 'Writes a file of the server\'s file storage; an existing file is kept unless `overwrite` is on. The storage\'s own path rules apply.',
            ports: ['out'],
            requiredPermissions: ['files:write'],
            configSchema: {
                type: 'object',
                properties: {
                    path: { type: 'string', title: 'Path' },
                    content: { type: 'string', title: 'Content', format: 'multiline' },
                    encoding: { type: 'string', title: 'Encoding', enum: ['utf8', 'base64'], default: 'utf8', description: 'base64 when the content is binary data written as text' },
                    overwrite: { type: 'boolean', title: 'Overwrite', default: false },
                },
                required: ['path', 'content'],
            },
            outputSchema: { type: 'object', properties: { size: { type: 'integer' } } },
            async execute(ctx) {
                needs(ctx, 'files:write');
                const path = String(ctx.config.path ?? '');
                const encoding = encodingOf(ctx.config.encoding);
                const bytes = Buffer.from(String(ctx.config.content ?? ''), encoding);
                if (bytes.length > MAX_WRITE_BYTES) throw new FlowStepError('config_error', `at most ${MAX_WRITE_BYTES} bytes can be written`);
                try {
                    if (writer) {
                        await writer(path, bytes, ctx.config.overwrite === true);
                    } else {
                        if (ctx.config.overwrite !== true && (await storage.exists(path))) throw new FlowStepError('step_error', `${path} exists (set overwrite to replace it)`, { code: 'exists' });
                        await storage.writeFile(path, bytes);
                    }
                    return { port: 'out', output: { size: bytes.length } };
                } catch (err) {
                    if (err instanceof FlowStepError) throw err;
                    throw failure(err);
                }
            },
        },
    ];
}
