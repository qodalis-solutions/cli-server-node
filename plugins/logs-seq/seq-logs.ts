import { QD_LOG_LEVELS, redactSecrets, redactSecretValues, type QdLogLevel } from '@qodalis/server-abstractions';
import { captureConsole, type CapturedLog } from './console-capture';
import { resolveOptions, type ResolvedSeqLogsOptions, type SeqLogsOptions } from './options';
import { SeqLogShipper } from './seq-log-shipper';
import { SeqLogStore } from './seq-log-store';

/** Seq's names for the levels. */
const SEQ_LEVEL: Record<QdLogLevel, string> = { DEBUG: 'Debug', INFO: 'Information', WARN: 'Warning', ERROR: 'Error' };

/** The CLEF event for one entry: `@t`, `@m`, `@l`, `@x` (an Error's stack), `SourceContext` and `Service`; the message and stack are redacted as the admin buffer redacts. */
export function toClef(log: CapturedLog, serviceName: string): string {
    const clean = (text: string) => redactSecretValues(redactSecrets(text));
    const event: Record<string, unknown> = {
        '@t': log.timestamp.toISOString(),
        '@m': clean(log.message),
        '@l': SEQ_LEVEL[log.level],
    };
    if (log.exception) event['@x'] = clean(log.exception);
    event.SourceContext = log.source;
    event.Service = serviceName;
    return JSON.stringify(event);
}

/** What {@link startSeqLogs} started. */
export interface SeqLogsHandle {
    /** The options with their defaults. */
    readonly options: ResolvedSeqLogsOptions;
    /** The Console's log history from Seq; undefined when `readHistory` is off. */
    readonly store?: SeqLogStore;
    readonly shipper: SeqLogShipper;
    /** Takes the console wrappers off and sends what is queued (at most 5 seconds). Calling it again waits for the same. */
    stop(): Promise<void>;
}

/**
 * Starts shipping this process's console output to Seq: wraps `console.log`, `console.warn` and `console.error` (passing every call on to
 * what was installed) and sends each entry of the minimum level or above. It works without the admin plugin. Throws when an option is invalid.
 * Mount `handle.store` as the plugin service `logs.store` to make Seq the Console's log history (the `logs-seq` plugin does).
 */
export function startSeqLogs(input: SeqLogsOptions): SeqLogsHandle {
    const options = resolveOptions(input);
    const shipper = new SeqLogShipper(options);
    const minimum = QD_LOG_LEVELS.indexOf(options.minimumLevel);
    const release = captureConsole((log) => {
        if (QD_LOG_LEVELS.indexOf(log.level) >= minimum) shipper.enqueue(toClef(log, options.serviceName));
    });
    let stopped: Promise<void> | undefined;
    return {
        options,
        store: options.readHistory ? new SeqLogStore(options, options.serviceName) : undefined,
        shipper,
        stop: () => {
            if (!stopped) {
                release();
                stopped = shipper.stop();
            }
            return stopped;
        },
    };
}
