import { CliStoredConfigProvider } from '@qodalis/cli-server-abstractions';

/** The live values the vault reads (`secrets.keepVersions`, `secrets.dueSoonDays`); the provider's `apply` updates them. */
export interface SecretSettings {
    keepVersions: number;
    dueSoonDays: number;
}

export const DEFAULT_SECRET_SETTINGS: Readonly<SecretSettings> = { keepVersions: 10, dueSoonDays: 14 };

/** `secrets`: how many replaced versions a secret keeps and how early a secret counts as due soon (spec 1b.2, 1b.3). */
export function createSecretsConfigProvider(live: SecretSettings): CliStoredConfigProvider {
    return new CliStoredConfigProvider({
        id: 'secrets',
        title: 'Secrets',
        description: 'The secrets vault: version history and the expiry warning',
        order: 35,
        sections: [
            {
                id: 'secrets',
                title: 'Secrets vault',
                settings: [
                    {
                        key: 'keepVersions',
                        label: 'Versions kept',
                        description: 'How many replaced versions of a secret are kept, so it can be restored (0 keeps none; a lower number drops the oldest at the next change)',
                        type: 'number',
                        default: DEFAULT_SECRET_SETTINGS.keepVersions,
                        validation: { min: 0, max: 50 },
                        unit: 'versions',
                        placeholder: '10',
                        group: 'History',
                        apply: (value) => {
                            live.keepVersions = typeof value === 'number' ? value : DEFAULT_SECRET_SETTINGS.keepVersions;
                        },
                    },
                    {
                        key: 'dueSoonDays',
                        label: 'Warn before expiry',
                        description: 'A secret counts as "due soon" this many days before it expires or before its rotation is due',
                        type: 'number',
                        default: DEFAULT_SECRET_SETTINGS.dueSoonDays,
                        validation: { min: 0, max: 365 },
                        unit: 'days',
                        placeholder: '14',
                        group: 'Expiry',
                        apply: (value) => {
                            live.dueSoonDays = typeof value === 'number' ? value : DEFAULT_SECRET_SETTINGS.dueSoonDays;
                        },
                    },
                ],
            },
        ],
    });
}
