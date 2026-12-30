import { format } from 'util';
import type { QdLogLevel } from '@qodalis/server-abstractions';

/** One call of `console.log`, `console.warn` or `console.error`. */
export interface CapturedLog {
    timestamp: Date;
    level: QdLogLevel;
    message: string;
    /** `console`, or `node` for a process warning Node printed itself. */
    source: string;
    /** The stack of the first `Error` among the arguments. */
    exception?: string;
}

/** `(node:1234) [DEP0205] DeprecationWarning: …`, `(node:1234) ExperimentalWarning: …`: a warning Node printed itself (it prints them through `console.error`). */
function isNodeWarning(message: string): boolean {
    return /^\(node:\d+\) (?:\[[A-Z0-9_]+\] )?[A-Za-z]*Warning:/.test(message);
}

/**
 * Wraps `console.log` (INFO), `console.warn` (WARN) and `console.error` (ERROR; WARN with source `node` for Node's own process warnings), the
 * rules of the admin plugin's log buffer, and hands each call to `onLog` before passing it on to whatever was installed. Returns what takes the
 * wrappers off: each console method is put back when it is still ours; when another wrapper was installed on top, ours stays as a plain
 * pass-through (it cannot be pulled out from under the other).
 */
export function captureConsole(onLog: (log: CapturedLog) => void): () => void {
    let active = true;
    const methods = { log: console.log, warn: console.warn, error: console.error };
    const wrappers: Partial<Record<keyof typeof methods, (...args: unknown[]) => void>> = {};

    const wrap = (name: keyof typeof methods, level: QdLogLevel): void => {
        const original = methods[name];
        const wrapper = function (this: unknown, ...args: unknown[]): void {
            if (active) {
                try {
                    const message = format(...args);
                    const warning = name === 'error' && isNodeWarning(message);
                    const error = args.find((a): a is Error => a instanceof Error && !!a.stack);
                    onLog({ timestamp: new Date(), level: warning ? 'WARN' : level, message, source: warning ? 'node' : 'console', exception: error?.stack });
                } catch {
                    // A log line that cannot be captured must not break the caller
                }
            }
            original.apply(console, args);
        };
        wrappers[name] = wrapper;
        console[name] = wrapper;
    };
    wrap('log', 'INFO');
    wrap('warn', 'WARN');
    wrap('error', 'ERROR');

    return () => {
        active = false;
        for (const name of ['log', 'warn', 'error'] as const) if (console[name] === wrappers[name]) console[name] = methods[name];
    };
}
