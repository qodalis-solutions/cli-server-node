import { CliStoredConfigProvider, type CliConfigSettingDefinition } from '@qodalis/cli-server-abstractions';

/** The live settings of the identity plugin (config provider `identity`, section `settings`). */
export interface IdentitySettings {
    /** Whether a person who signs in with a provider and has no account gets one. */
    signUp: boolean;
    /** The groups of an account created by a sign-up; each must exist. */
    signUpGroups: string[];
    /** Link a sign-in to the one user whose email equals the provider's verified email (off: that hands an account to whoever controls the email there). */
    linkByEmail: boolean;
    /** Sign-up only for these email domains; empty: any. */
    allowedEmailDomains: string[];
    /** Whether the users plugin's password form works (members of `admin` can always use it). */
    passwordSignIn: boolean;
}

/** The id of the settings provider. */
export const IDENTITY_SETTINGS_ID = 'identity';

export const DEFAULT_SETTINGS: IdentitySettings = {
    signUp: false,
    signUpGroups: ['users'],
    linkByEmail: false,
    allowedEmailDomains: [],
    passwordSignIn: true,
};

/** The settings, with `defaults` (the code's options) as the defaults. */
export function identitySettingDefinitions(defaults: Partial<IdentitySettings> = {}): CliConfigSettingDefinition[] {
    const d = { ...DEFAULT_SETTINGS, ...defaults };
    return [
        { key: 'signUp', label: 'Sign-up', description: 'A person who signs in with a provider and has no account gets one', type: 'boolean', default: d.signUp },
        { key: 'signUpGroups', label: 'Sign-up groups', description: 'The groups of an account created by a sign-up (each must exist)', type: 'string[]', default: d.signUpGroups, choices: { provider: 'groups' } },
        { key: 'linkByEmail', label: 'Link by email', description: "Sign in as the one user whose email equals the provider's verified email. Off by default: whoever controls that email at the provider gets the account", type: 'boolean', default: d.linkByEmail },
        { key: 'allowedEmailDomains', label: 'Allowed email domains', description: 'Sign-up only for these email domains (example.com); empty: any', type: 'string[]', default: d.allowedEmailDomains, placeholder: 'example.com' },
        { key: 'passwordSignIn', label: 'Password sign-in', description: 'The password form works. Off: only members of admin can use it, so a broken provider never locks the operator out', type: 'boolean', default: d.passwordSignIn },
    ];
}

/** A provider of the settings, for a plugin that was not given one (the entry gives the server's). */
export function createIdentitySettingsProvider(defaults: Partial<IdentitySettings> = {}): CliStoredConfigProvider {
    return new CliStoredConfigProvider({
        id: IDENTITY_SETTINGS_ID,
        title: 'Identity',
        description: 'Sign-in with external providers: sign-up, linking and the password form',
        order: 72,
        sections: [{ id: 'settings', title: 'Sign-in providers', settings: identitySettingDefinitions(defaults) }],
    });
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).map((v) => String(v).trim()).filter(Boolean);

/** The effective settings of a provider: the stored value, else the default. */
export function readIdentitySettings(provider: Pick<CliStoredConfigProvider, 'value'>): IdentitySettings {
    const flag = (key: string, fallback: boolean) => {
        const v = provider.value('settings', key);
        return typeof v === 'boolean' ? v : fallback;
    };
    return {
        signUp: flag('signUp', DEFAULT_SETTINGS.signUp),
        signUpGroups: list(provider.value('settings', 'signUpGroups')),
        linkByEmail: flag('linkByEmail', DEFAULT_SETTINGS.linkByEmail),
        allowedEmailDomains: list(provider.value('settings', 'allowedEmailDomains')).map((d) => d.replace(/^@/, '').toLowerCase()),
        passwordSignIn: flag('passwordSignIn', DEFAULT_SETTINGS.passwordSignIn),
    };
}
