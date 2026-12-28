import { isValidSecretEnvironment } from '@qodalis/cli-server-abstractions';

/** The default of the setting `secrets.environments`. */
export const DEFAULT_SECRET_ENVIRONMENTS = 'dev, staging, prod';

/**
 * The known environments (spec 1b.6): the setting split on commas, trimmed, lower-cased, invalid and empty names and duplicates dropped, in
 * order, then the server's own environment when it is not in the list.
 */
export function parseKnownEnvironments(setting: string | undefined | null, current?: string): string[] {
    const out: string[] = [];
    for (const part of String(setting ?? '').split(',')) {
        const name = part.trim().toLowerCase();
        if (isValidSecretEnvironment(name) && !out.includes(name)) out.push(name);
    }
    if (current && !out.includes(current)) out.push(current);
    return out;
}

/** The environment of a server: the option, else `QCLI_ENVIRONMENT`; none is the base. A wrong name is an error (the server does not start). */
export function resolveSecretEnvironment(option: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const fromEnv = env.QCLI_ENVIRONMENT?.trim();
    const value = option !== undefined && option !== '' ? option : fromEnv;
    if (value === undefined || value === '') return undefined;
    if (!isValidSecretEnvironment(value)) {
        throw new Error(`${option !== undefined && option !== '' ? 'the option environment' : 'QCLI_ENVIRONMENT'} is "${value}": an environment is lower case letters, digits and - (1 to 32 characters)`);
    }
    return value;
}
