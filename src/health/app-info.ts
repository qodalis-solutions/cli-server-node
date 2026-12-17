import { CliAppInfo, CliAppOptions } from '@qodalis/cli-server-abstractions';

/** The process start, as the status' `startedAt`. */
export const PROCESS_STARTED_AT = new Date().toISOString();

/** The app info: the host's option, else `QCLI_APP_VERSION` / `QCLI_APP_BUILT_AT` (read once, here). */
export function resolveAppInfo(options?: CliAppOptions, env: NodeJS.ProcessEnv = process.env, startedAt = PROCESS_STARTED_AT): CliAppInfo {
    const builtAt = options?.builtAt instanceof Date ? options.builtAt.toISOString() : options?.builtAt;
    return {
        name: clean(options?.name),
        version: clean(options?.version) ?? clean(env.QCLI_APP_VERSION),
        builtAt: clean(builtAt) ?? clean(env.QCLI_APP_BUILT_AT),
        startedAt,
    };
}

function clean(value: string | undefined): string | null {
    const t = value?.trim();
    return t ? t : null;
}
