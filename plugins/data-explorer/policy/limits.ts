import {
    DataExplorerCaller,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';

// The source options that keep data from leaking (spec: web-cli
// docs/superpowers/specs/2026-11-12-data-explorer-hardening-design.md).

/**
 * The longest query text the policy reads, in characters. Far above anything written by hand; a longer text is
 * refused outright, so no check can be driven with megabytes.
 */
export const MAX_QUERY_LENGTH = 100000;

/**
 * Why a query text is refused for its length, or undefined: "The query is longer than 100,000 characters". The
 * executor calls it before anything else; every exported check also answers with it (or with the safe value of its
 * kind: `splitSqlStatements` returns the text as one statement, `statementKind` says `other-write`,
 * `writeEstimateQuery` says undefined) for a longer text.
 */
export function queryLengthError(query: string): string | undefined {
    return typeof query === 'string' && query.length > MAX_QUERY_LENGTH ? 'The query is longer than 100,000 characters' : undefined;
}

/** Whether the text is over {@link MAX_QUERY_LENGTH}. */
export const queryTooLong = (query: string): boolean => typeof query === 'string' && query.length > MAX_QUERY_LENGTH;

/**
 * Whether a source only reads (`readOnly` defaults to true). Kept here rather than imported, so
 * this package works with older versions of the abstractions package.
 */
export function isReadOnly(options: Pick<DataExplorerProviderOptions, 'readOnly'>): boolean {
    return options.readOnly !== false;
}

/** The permissions of `options.requiredPermissions` the caller lacks (none on an open server). */
export function missingPermissions(
    permissions: readonly string[] | undefined,
    caller: DataExplorerCaller | undefined,
): string[] {
    if (!permissions?.length || !caller?.hasPermission) return [];
    return permissions.filter((p) => !caller.hasPermission!(p));
}

/** Whether the caller may use the source. */
export function canUseSource(options: DataExplorerProviderOptions, caller: DataExplorerCaller | undefined): boolean {
    return missingPermissions(options.requiredPermissions, caller).length === 0;
}

/** Whether the caller may export results of the source (advisory). */
export function canExport(options: DataExplorerProviderOptions, caller: DataExplorerCaller | undefined): boolean {
    return missingPermissions(options.exportPermissions, caller).length === 0;
}

export const UNICODE_IDENTIFIER_MESSAGE = 'This source masks columns: write names without Unicode escapes (U&"...")';

export function maskedColumnMessage(name: string): string {
    return `Masked column '${name}' can only be selected by its own name`;
}

export function wholeRowMessage(name: string): string {
    return `'${name}' is a whole row and this source masks columns: select its columns by name`;
}

/** `\uXXXX` escapes decoded, as the driver reads them (`"\u0024out"` is `$out`). */
export function decodeJsonEscapes(text: string): string {
    return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The depth a parsed value may nest to when it is walked for masked fields (deeper is refused, never walked). */
export const MAX_MASK_WALK_DEPTH = 200;

export const maskedRefusal = (what: string): string => `This source masks columns: ${what} is not allowed`;

/** What a write is counted by before it runs (the confirmation shows the count). */
export interface DataExplorerWriteEstimate {
    /** The table or collection, without quotes. */
    object: string;
    /** A query that counts the rows or documents the write touches, in the source's own language. */
    countQuery: string;
}

// ── Rate limit ──────────────────────────────────────────────────────

/** Source and caller pairs kept at most before the ones whose window has passed are dropped. */
export const MAX_TRACKED_CALLERS = 10_000;

/** Sliding-window counter of executes per source and caller. */
export class DataExplorerRateLimiter {
    private readonly hits = new Map<string, { times: number[]; windowMs: number }>();

    constructor(private readonly now: () => number = Date.now) {}

    /** Records an execute; false when the caller is over the source's limit (not recorded then). */
    tryAcquire(options: DataExplorerProviderOptions, caller: DataExplorerCaller | undefined): boolean {
        const limit = options.rateLimit;
        if (!limit || limit.maxQueries <= 0 || limit.windowSeconds <= 0) return true;
        const key = `${options.name}\u0000${caller?.userId ?? caller?.remoteAddress ?? 'anonymous'}`;
        const now = this.now();
        const windowMs = limit.windowSeconds * 1000;
        const recent = (this.hits.get(key)?.times ?? []).filter((t) => t > now - windowMs);
        if (recent.length >= limit.maxQueries) {
            this.hits.set(key, { times: recent, windowMs });
            return false;
        }
        recent.push(now);
        this.hits.set(key, { times: recent, windowMs });
        if (this.hits.size > MAX_TRACKED_CALLERS) this.sweep(now);
        return true;
    }

    /** Drops the callers whose last query is out of the window (remote addresses seen once). */
    private sweep(now: number): void {
        for (const [key, { times, windowMs }] of this.hits) {
            if (times[times.length - 1] <= now - windowMs) this.hits.delete(key);
        }
    }
}
