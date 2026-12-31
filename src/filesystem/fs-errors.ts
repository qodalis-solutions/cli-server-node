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

/** An error of the OS storage that says a name is too long (`ENAMETOOLONG`: errno 63 on macOS, 36 on Linux), also when the storage wrapped it. */
export function isNameTooLong(err: unknown): boolean {
    for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
        if ((e as { code?: unknown }).code === 'ENAMETOOLONG') return true;
    }
    return false;
}

/**
 * The status, code, message and extra body fields of any error the services can throw. `detail` is the raw text for the server log:
 * a 500 answers a generic `message` (the storage's text carries paths, SQL or SDK messages).
 */
export function describeError(err: unknown): { status: number; code: string; message: string; detail: string; extra: Record<string, unknown> } {
    if (err instanceof FsApiError) return { status: err.status, code: err.code, message: err.message, detail: err.message, extra: err.extra };
    const message = (err as Error)?.message ?? String(err);
    if (isFsError(err, FileNotFoundError)) return { status: 404, code: 'not_found', message, detail: message, extra: {} };
    if (isFsError(err, PermissionDeniedError)) return { status: 403, code: 'forbidden', message, detail: message, extra: {} };
    if (isFsError(err, NotADirectoryError)) return { status: 400, code: 'not_a_directory', message, detail: message, extra: {} };
    if (isFsError(err, IsADirectoryError)) return { status: 400, code: 'is_a_directory', message, detail: message, extra: {} };
    if (isFsError(err, FileExistsError)) return { status: 409, code: 'exists', message, detail: message, extra: {} };
    if (isFsError(err, WriteConflictError)) return { status: 412, code: 'conflict', message, detail: message, extra: { etag: (err as WriteConflictError).etag } };
    // The OS file system has a limit of its own (Linux: 255 bytes per name; the contract counts 1-255 code points): a name it refuses as too long is the caller's, as any invalid name. The
    // refusal is atomic, so a move, copy or write that failed this way left its source untouched
    if (isNameTooLong(err)) return { status: 400, code: 'invalid_name', message: 'Invalid name: the storage does not take a name this long', detail: message, extra: {} };
    if (err instanceof PagingError) return { status: 400, code: 'invalid_request', message, detail: message, extra: { field: err.field } };
    return { status: 500, code: 'internal', message: 'Internal server error', detail: message, extra: {} };
}

/** True for the errors that are the caller's doing (logged as a warning, not an error). */
export function isClientError(err: unknown): boolean {
    return describeError(err).status < 500;
}
