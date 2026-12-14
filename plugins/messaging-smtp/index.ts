export { SmtpProvider, SmtpSettings, smtpProviderType, smtpSettingsOf, toProviderError } from './provider';
/** The plugin's entry point (`builder.addPlugin(smtpPluginEntry)`): registers the `smtp` provider type on the messaging plugin. */
export * as smtpPluginEntry from './plugin';
