import { existsSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { normalizeLogLevel, type QdLogLevel } from '@qodalis/server-abstractions';

/** Where and how the logs are sent to Seq and read back (`startSeqLogs(options)`; the plugin's settings are the first five). */
export interface SeqLogsOptions {
    /** The Seq server, an absolute http(s) URL, e.g. `http://seq:5341`. Required. */
    serverUrl: string;
    /** Sent as `X-Seq-ApiKey`; needs the Ingest permission, and Read too when `readHistory` is on. Without one the server must accept requests without a key. */
    apiKey?: string;
    /** The `Service` property of every entry, so services that write to one Seq can be told apart. Default: the host's package name (see {@link defaultServiceName}). */
    serviceName?: string;
    /** The lowest level sent (`DEBUG`, `INFO`, `WARN`, `ERROR`; default `INFO`). */
    minimumLevel?: string;
    /** Whether the Console's Logs page reads its history from Seq (default true). Turn it off in a service that only writes. */
    readHistory?: boolean;
    /** How many entries wait at most while Seq is slow or down; the oldest are dropped beyond it (default 10000). */
    queueLimit?: number;
    /** The most entries sent in one request (default 500). */
    batchSize?: number;
    /** How long entries wait to be sent together, in milliseconds (default 2000). */
    flushIntervalMs?: number;
    /** The timeout of a request to Seq, in milliseconds (default 10000). */
    requestTimeoutMs?: number;
    /** The HTTP client (default the global `fetch`): a test's own. */
    fetch?: typeof fetch;
}

/** The options with every default filled in and checked. */
export interface ResolvedSeqLogsOptions {
    /** The server URL without a trailing slash. */
    serverUrl: string;
    apiKey?: string;
    serviceName: string;
    minimumLevel: QdLogLevel;
    readHistory: boolean;
    queueLimit: number;
    batchSize: number;
    flushIntervalMs: number;
    requestTimeoutMs: number;
    fetch: typeof fetch;
}

/** The name used when the host has no package name. */
export const FALLBACK_SERVICE_NAME = 'qodalis-server';

/**
 * The host's name: `name` of the nearest package.json above the process's main module, else above the working directory;
 * {@link FALLBACK_SERVICE_NAME} when there is none.
 */
export function defaultServiceName(mainFile: string | undefined = require.main?.filename, cwd: string = process.cwd()): string {
    for (const start of [mainFile ? dirname(mainFile) : undefined, cwd]) {
        for (let dir = start ? resolve(start) : undefined; dir; dir = dirname(dir) === dir ? undefined : dirname(dir)) {
            const file = join(dir, 'package.json');
            if (!existsSync(file)) continue;
            try {
                const name = JSON.parse(readFileSync(file, 'utf8')).name;
                if (typeof name === 'string' && name.trim()) return name.trim();
            } catch {
                // an unreadable package.json: look further up
            }
        }
    }
    return FALLBACK_SERVICE_NAME;
}

/** Fills in the defaults; throws `Error` when an option is invalid. */
export function resolveOptions(options: SeqLogsOptions): ResolvedSeqLogsOptions {
    let url: URL;
    try {
        url = new URL(options.serverUrl);
    } catch {
        throw new Error('SeqLogsOptions.serverUrl must be an absolute http(s) URL.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('SeqLogsOptions.serverUrl must be an absolute http(s) URL.');
    const minimumLevel = options.minimumLevel === undefined || options.minimumLevel === '' ? 'INFO' : normalizeLogLevel(options.minimumLevel);
    if (!minimumLevel) throw new Error('SeqLogsOptions.minimumLevel must be DEBUG, INFO, WARN or ERROR.');
    const queueLimit = options.queueLimit ?? 10_000;
    const batchSize = options.batchSize ?? 500;
    const flushIntervalMs = options.flushIntervalMs ?? 2000;
    const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    if (!Number.isInteger(queueLimit) || queueLimit < 1) throw new Error('SeqLogsOptions.queueLimit must be at least 1.');
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('SeqLogsOptions.batchSize must be at least 1.');
    if (!(flushIntervalMs >= 0)) throw new Error('SeqLogsOptions.flushIntervalMs may not be negative.');
    if (!(requestTimeoutMs > 0)) throw new Error('SeqLogsOptions.requestTimeoutMs must be positive.');
    return {
        serverUrl: options.serverUrl.replace(/\/+$/, ''),
        apiKey: options.apiKey?.trim() || undefined,
        serviceName: options.serviceName?.trim() || defaultServiceName(),
        minimumLevel,
        readHistory: options.readHistory ?? true,
        queueLimit,
        batchSize,
        flushIntervalMs,
        requestTimeoutMs,
        fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    };
}
