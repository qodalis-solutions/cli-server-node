import { CliActionError } from './action-error';
import { GuardedBlockedError, guardedFetch, type GuardedFetchFn } from '../http/guarded-fetch';

/** The most answer bytes read; a longer body is cut and marked `truncated`. */
export const HTTP_ACTION_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface HttpActionDeps {
    /** The guarded client (default: {@link guardedFetch}); tests inject one that reaches a local server. */
    fetch?: GuardedFetchFn;
}

export interface HttpActionInput {
    /** Default `GET`. */
    method?: string;
    url: string;
    headers?: Record<string, string>;
    /** `undefined` and `null` send no body; a string is sent as is; any other value as JSON (`Content-Type: application/json` unless the headers set one). */
    body?: unknown;
    /** Status codes or classes, as strings or numbers (`"2xx"`, `404`); default `["2xx"]`. */
    expectStatus?: Array<string | number>;
    /** When not empty the host must match: exact, or `*.example.com` for its sub-domains (not `example.com` itself). */
    allowedHosts?: string[];
    /** Sent as the header `Idempotency-Key`. */
    idempotencyKey?: string;
    /** Default 30000. */
    timeoutMs?: number;
}

export interface HttpActionResult {
    status: number;
    /** Lower-case names. */
    headers: Record<string, string>;
    /** Parsed JSON for a JSON answer that parses, else the text. */
    body: unknown;
    truncated?: boolean;
}

/** True when `host` is allowed by one entry of `allowed`: exact (case-insensitive) or `*.suffix` for sub-domains. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    return allowed.some((entry) => {
        const e = String(entry).trim().toLowerCase();
        if (e.startsWith('*.')) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
        return h === e;
    });
}

function statusExpected(status: number, expected: ReadonlyArray<string | number>): boolean {
    return expected.some((item) => {
        const text = String(item).trim().toLowerCase();
        return /^[1-5]xx$/.test(text) ? Math.floor(status / 100) === Number(text[0]) : text === String(status);
    });
}

/**
 * One HTTP call through the SSRF-guarded client: http and https only, every resolved address checked, no redirects
 * (a 3xx is the answer), at most 256 KB of the answer read. Errors are {@link CliActionError}: `http_blocked` (scheme,
 * address or host refused), `http_status` (a status outside `expectStatus`; the answer is the error's `output`) and
 * `http_error` (network failure or timeout).
 */
export async function runHttpAction(deps: HttpActionDeps, input: HttpActionInput, signal?: AbortSignal): Promise<HttpActionResult> {
    const doFetch = deps.fetch ?? guardedFetch;
    let url: URL;
    try {
        url = new URL(input.url);
    } catch {
        throw new CliActionError('http_blocked', 'the URL is not valid');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new CliActionError('http_blocked', 'the URL must be http or https');
    if (input.allowedHosts?.length && !hostAllowed(url.hostname, input.allowedHosts)) {
        throw new CliActionError('http_blocked', `the host ${url.hostname} is not allowed`);
    }

    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    const has = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
    let body: string | undefined;
    if (typeof input.body === 'string') body = input.body;
    else if (input.body !== undefined && input.body !== null) {
        body = JSON.stringify(input.body);
        if (!has('content-type')) headers['Content-Type'] = 'application/json';
    }
    if (input.idempotencyKey) headers['Idempotency-Key'] = input.idempotencyKey;

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    let answer;
    try {
        answer = await doFetch(input.url, { method: (input.method ?? 'GET').toUpperCase(), headers, body, signal: combined, maxBodyBytes: HTTP_ACTION_MAX_BODY_BYTES });
    } catch (err) {
        if (err instanceof GuardedBlockedError) throw new CliActionError('http_blocked', err.message);
        const cause = err as { name?: string; message?: string };
        if (timeout.signal.aborted) throw new CliActionError('http_error', 'the request timed out');
        if (signal?.aborted || cause.name === 'AbortError') throw new CliActionError('http_error', 'the request was cancelled');
        throw new CliActionError('http_error', cause.message || 'the request failed');
    } finally {
        clearTimeout(timer);
    }

    const text = answer.text ?? '';
    let parsed: unknown = text;
    const contentType = answer.headerValues?.['content-type'] ?? answer.headers.get('content-type') ?? '';
    if (!answer.truncated && /json/i.test(contentType)) {
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = text;
        }
    }
    const result: HttpActionResult = { status: answer.status, headers: answer.headerValues ?? {}, body: parsed, ...(answer.truncated ? { truncated: true } : {}) };
    if (!statusExpected(answer.status, input.expectStatus?.length ? input.expectStatus : ['2xx'])) {
        throw new CliActionError('http_status', `HTTP ${answer.status}`, result);
    }
    return result;
}
