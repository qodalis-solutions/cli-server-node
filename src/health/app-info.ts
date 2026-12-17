import { CliAppInfo, CliAppOptions } from '@qodalis/cli-server-abstractions';

/** The process start, as the status' `startedAt`. */
export const PROCESS_STARTED_AT = new Date().toISOString();

/** The app info: the host's option, else `QCLI_APP_VERSION` / `QCLI_APP_BUILT_AT` (read once, here). */
export function resolveAppInfo(options?: CliAppOptions, env: NodeJS.ProcessEnv = process.env, startedAt = PROCESS_STARTED_AT): CliAppInfo {
    const builtAt = options?.builtAt instanceof Date ? options.builtAt.toISOString() : options?.builtAt;
    return {
        name: clean(options?.name),
        version: clean(options?.version) ?? clean(env.QCLI_APP_VERSION),
        builtAt: clean(builtAt) != null ? normalizeTime(clean(builtAt)) : normalizeTime(clean(env.QCLI_APP_BUILT_AT)),
        startedAt,
    };
}

function clean(value: string | undefined): string | null {
    const t = value?.trim();
    return t ? t : null;
}

/**
 * An ISO 8601 time as the servers write it (`2026-12-17T08:00:00.000Z`), null when it is not a date (as .NET). A time
 * without an offset is UTC, never the process's local time.
 */
export function normalizeTime(value: string | null): string | null {
    if (!value) return null;
    const utc = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/i.test(value) ? `${value}Z` : value;
    const t = Date.parse(utc);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
}
