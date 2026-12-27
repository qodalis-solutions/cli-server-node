/**
 * The input rules of the data explorer operations, shared by the REST routes, the `data_*` MCP tools and the `data`
 * server command: the refusal of a bad request, the limits, and the readers of each argument (a JSON number or the
 * digits of a query string; a text argument is a bounded string). One copy, so every caller refuses the same way.
 */
import { DATA_EXPLORER_PARAMETER_TYPES, DataExplorerErrorCode, isParameterType } from '@qodalis/cli-server-abstractions';

/** A request the routes refuse before the executor sees it: answered 400 `{ error }` (the MCP tools answer `invalid_argument`). */
export class BadRequest extends Error {}

/**
 * The status a refusal of the caller or of the request's target has; every other refusal has none of its own.
 * `/execute` answers its own refusals with HTTP 200 (see its handler), `query_too_long` included.
 */
export const REFUSAL_STATUS: Partial<Record<DataExplorerErrorCode, number>> = {
    forbidden: 403,
    unknown_source: 404,
    unknown_object: 404,
    duplicate_request: 409,
    rate_limited: 429,
    query_too_long: 413,
};

/** Longest `requestId` a client may send. */
export const MAX_REQUEST_ID_LENGTH = 128;
/** Longest paging `cursor` (an opaque string the provider made). */
export const MAX_CURSOR_LENGTH = 512;
/** Most objects a page of `GET /objects` holds, and rows a page of browse holds. */
export const MAX_OBJECTS_PAGE_SIZE = 100;
export const MAX_BROWSE_PAGE_SIZE = 200;
export const MAX_NAME_LENGTH = 1024;
/** Most objects `GET /relations` may be asked for. */
export const MAX_RELATIONS_LIMIT = 500;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A required, non-empty string field. */
export function requireString(value: unknown, name: string, max = MAX_NAME_LENGTH): string {
    if (typeof value !== 'string' || value === '') throw new BadRequest(`"${name}" is required and must be a non-empty string.`);
    if (value.length > max) throw new BadRequest(`"${name}" is too long.`);
    return value;
}

/** An optional string field (absent or empty counts as absent). */
export function optionalString(value: unknown, name: string, max = MAX_NAME_LENGTH): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') throw new BadRequest(`"${name}" must be a string.`);
    if (value.length > max) throw new BadRequest(`"${name}" is too long.`);
    return value;
}

/** An optional whole number from `min` to `max`, from a JSON number or the digits of a query string. */
export function optionalInteger(value: unknown, name: string, min: number, max: number): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`"${name}" must be a whole number from ${min} to ${max}.`);
    return n;
}

export const optionalRequestId = (value: unknown): string | undefined => optionalString(value, 'requestId', MAX_REQUEST_ID_LENGTH);

export function optionalParameters(value: unknown): Record<string, unknown> | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isRecord(value)) throw new BadRequest('"parameters" must be an object.');
    return value;
}

/** The `parameterTypes` of a request: an object of parameter names and type names, or 400. */
export function optionalParameterTypes(value: unknown): Record<string, string> | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isRecord(value)) throw new BadRequest('"parameterTypes" must be an object.');
    for (const [name, type] of Object.entries(value)) {
        if (!isParameterType(type)) throw new BadRequest(`"parameterTypes.${name}" must be one of ${DATA_EXPLORER_PARAMETER_TYPES.join(', ')}.`);
    }
    return value as Record<string, string>;
}

/** The status and JSON body of a refusal of a GET route: the code's own status, else 400. */
export function refusalParts(failure: { error: string; errorCode?: DataExplorerErrorCode }): { status: number; body: Record<string, unknown> } {
    return { status: (failure.errorCode && REFUSAL_STATUS[failure.errorCode]) || 400, body: { error: failure.error, ...(failure.errorCode ? { errorCode: failure.errorCode } : {}) } };
}

/**
 * The status and JSON body of the failure of a POST route: the code's own status when it has one (`{ error, errorCode }`),
 * else 200 with the failure itself (`success: false`), like `/execute`.
 */
export function postFailureParts(failure: { success: false; error: string; errorCode?: DataExplorerErrorCode }): { status: number; body: unknown } {
    const status = failure.errorCode && REFUSAL_STATUS[failure.errorCode];
    return status ? { status, body: { error: failure.error, errorCode: failure.errorCode } } : { status: 200, body: failure };
}
