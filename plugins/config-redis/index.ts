export {
    CliRedisConfigStore,
    CliRedisConfigStoreOptions,
    CliRedisConfigClient,
    DEFAULT_REDIS_CONFIG_KEY_PREFIX,
    DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
    REDIS_CONFIG_WRITE_SCRIPT,
    REDIS_CONFIG_VERSIONS_SCRIPT,
} from './redis-config-store';
export { configRedisInstalledPlugin } from './package-info';
/** The plugin's entry point (`builder.addPlugin(configRedisPluginEntry, options)`; what the marketplace loads). */
export * as configRedisPluginEntry from './plugin';
export { RedisUnavailableError, RedisFailFast, REDIS_FAIL_FAST_MS } from './fail-fast';
