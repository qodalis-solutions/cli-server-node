/**
 * Simple structured logger with category prefixes.
 */
import { redactSecretValues } from '@qodalis/cli-server-abstractions';

export interface Logger {
    debug(message: string, ...args: unknown[]): void;
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
}

/** A log argument without the registered secret values (text and the message of an error; anything else as it is). */
function redactArg(arg: unknown): unknown {
    if (typeof arg === 'string') return redactSecretValues(arg);
    if (arg instanceof Error) {
        const message = redactSecretValues(arg.message);
        if (message === arg.message) return arg;
        const copy = new Error(message);
        copy.name = arg.name;
        copy.stack = arg.stack ? redactSecretValues(arg.stack) : undefined;
        return copy;
    }
    return arg;
}

export function createLogger(category: string): Logger {
    const prefix = `[${category}]`;
    return {
        debug: (msg, ...args) => console.debug(`${prefix} ${redactSecretValues(msg)}`, ...args.map(redactArg)),
        info: (msg, ...args) => console.log(`${prefix} ${redactSecretValues(msg)}`, ...args.map(redactArg)),
        warn: (msg, ...args) => console.warn(`${prefix} ${redactSecretValues(msg)}`, ...args.map(redactArg)),
        error: (msg, ...args) => console.error(`${prefix} ${redactSecretValues(msg)}`, ...args.map(redactArg)),
    };
}
