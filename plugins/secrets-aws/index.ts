export { awsSecretsBackend, awsSettingDefinitions, signV4, AWS_BACKEND_ID, type AwsSecretsOptions, type SigV4Input, type SigV4Output } from './aws';
/** The plugin's entry point (`builder.addPlugin(awsSecretsPluginEntry)`; what the Plugin store loads). */
export * as awsSecretsPluginEntry from './plugin';
