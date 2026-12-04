export { CliDockerBuilder, DOCKER_PERMISSION_ENTRIES } from './builder';
export type { CliDockerPluginResult } from './builder';
export { DOCKER_CONSOLE_MODULE, dockerConsolePage } from './console-page';
export { createDockerController, DockerPermissions, DOCKER_PREFIX } from './controller';
export { DockerService, DEFAULT_SHELL, HOST_NAME_PATTERN, LOCAL_HOST, OPERATION_EVENT, UNPROTECTED_TEXT } from './service';
export { readComposeFile, checkComposeFile, findRootComposeFile, discoverComposeStacks, STACK_NAME, COMPOSE_FILE_NAMES } from './compose';
export { containerName } from './shapes';
export { validateSpec, mapSpec, specFromInspect, maskSpec, resolveMasked, canonicalSpec, changedFields, normalizeHostPath, bindAllowed, checkBindMounts, checkPrivileged, hasGatedPowers, hasBindOutside, composeSourceVerdict, nestedBind, hostNetworkNamed, IN_PLACE_FIELDS } from './containers';
export type { ContainerSpec } from './containers';
export { parseOptions, parsePublish, parseVolume, parseMount, parseRestart, parseSize, parseDuration, wordsAfterVerb } from './run-options';
export type { DockerSettings, DockerCaller, DockerHostInfo, ContainerAction, ExecResult, PruneResult } from './service';
export { DockerError, EngineClient, parseEndpoint } from './engine';
export type { DockerHostConfig } from './engine';
export { dockerSettings, readDockerSettings } from './settings';
export { DockerMcpToolProvider } from './mcp';
export { createExecSocket, EXEC_SOCKET_PATH } from './exec-socket';
export type * from './shapes';
/** The plugin's entry point (`builder.addPlugin(dockerPluginEntry, options)`; what the marketplace loads). */
export * as dockerPluginEntry from './plugin';
