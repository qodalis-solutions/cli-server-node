import {
    FileExistsError,
    FileNotFoundError,
    IsADirectoryError,
    NotADirectoryError,
    PermissionDeniedError,
    WriteConflictError,
} from '@qodalis/server-plugin-filesystem';
import { PagingError } from '@qodalis/server-abstractions';

/** An error of the filesystem API with its HTTP status and stable `code`; `extra` is merged into the JSON body. */
export class FsApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly extra: Record<string, unknown> = {},
    ) {
        super(message);
        this.name = 'FsApiError';
    }
}

/**
 * True for an error of that class, also from another copy of the filesystem package (a storage installed at
 * runtime brings its own): matched by its name.
 */
export function isFsError<T extends Error>(err: unknown, type: new (...args: never[]) => T): err is T {
    return err instanceof type || (err instanceof Error && err.name === type.name);
}

/** The status, code, message and extra body fields of any error the services can throw. */
export function describeError(err: unknown): { status: number; code: string; message: string; extra: Record<string, unknown> } {
    if (err instanceof FsApiError) return { status: err.status, code: err.code, message: err.message, extra: err.extra };
    const message = (err as Error)?.message ?? String(err);
    if (isFsError(err, FileNotFoundError)) return { status: 404, code: 'not_found', message, extra: {} };
    if (isFsError(err, PermissionDeniedError)) return { status: 403, code: 'forbidden', message, extra: {} };
    if (isFsError(err, NotADirectoryError)) return { status: 400, code: 'not_a_directory', message, extra: {} };
    if (isFsError(err, IsADirectoryError)) return { status: 400, code: 'is_a_directory', message, extra: {} };
    if (isFsError(err, FileExistsError)) return { status: 409, code: 'exists', message, extra: {} };
    if (isFsError(err, WriteConflictError)) return { status: 412, code: 'conflict', message, extra: { etag: (err as WriteConflictError).etag } };
    if (err instanceof PagingError) return { status: 400, code: 'invalid_request', message, extra: { field: err.field } };
    return { status: 500, code: 'internal', message, extra: {} };
}

/** True for the errors that are the caller's doing (logged as a warning, not an error). */
export function isClientError(err: unknown): boolean {
    return describeError(err).status < 500;
}
