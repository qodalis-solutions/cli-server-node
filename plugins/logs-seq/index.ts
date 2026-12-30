export { startSeqLogs, toClef, SeqLogsHandle } from './seq-logs';
export { SeqLogsOptions, ResolvedSeqLogsOptions, resolveOptions, defaultServiceName, FALLBACK_SERVICE_NAME } from './options';
export { SeqLogShipper, SeqLogShipperOptions } from './seq-log-shipper';
export { SeqLogStore, SeqLogStoreOptions, SEQ_MAX_DEPTH, seqFilter, seqHistogramQuery, seqLiteral, seqTime } from './seq-log-store';
export { captureConsole, CapturedLog } from './console-capture';
export { logsSeqInstalledPlugin, LOGS_SEQ_PLUGIN_ID } from './package-info';
/** The plugin's entry point (`builder.addPlugin(logsSeqPluginEntry, options)`; what the marketplace loads). */
export * as logsSeqPluginEntry from './plugin';
