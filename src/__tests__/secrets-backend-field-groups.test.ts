/** The forms of the secret backends: the rarely needed fields sit in the group `advanced`, a field that depends on another shows only when it applies; keys and their order do not change. */
import { describe, expect, it } from 'vitest';
import { cliConfigConditionHolds, type CliConfigSettingDefinition, type CliConfigValue } from '@qodalis/cli-server-abstractions';
import { awsSettingDefinitions } from '@qodalis/cli-server-plugin-secrets-aws';
import { azureSettingDefinitions } from '@qodalis/cli-server-plugin-secrets-azure';
import { hashicorpSettingDefinitions } from '@qodalis/cli-server-plugin-secrets-hashicorp';

const advancedOf = (settings: CliConfigSettingDefinition[]) => settings.filter((s) => s.group === 'advanced').map((s) => s.key);
const shows = (settings: CliConfigSettingDefinition[], key: string, values: Record<string, CliConfigValue>): boolean => {
    const when = settings.find((s) => s.key === key)!.visibleWhen;
    return when ? cliConfigConditionHolds(when, (k) => values[k]) : true;
};

describe('the field groups of the secret backends', () => {
    it('hashicorp: namespace, approleMount, caCert, skipTlsVerify and pathPrefix are advanced; the rest is not', () => {
        const s = hashicorpSettingDefinitions();
        expect(s.map((f) => f.key)).toEqual(['address', 'namespace', 'mountPath', 'kvVersion', 'pathPrefix', 'auth', 'token', 'roleId', 'secretId', 'approleMount', 'caCert', 'skipTlsVerify']);
        expect(advancedOf(s).sort()).toEqual(['approleMount', 'caCert', 'namespace', 'pathPrefix', 'skipTlsVerify']);
        expect(s.filter((f) => f.validation?.required).every((f) => f.group === undefined)).toBe(true);
        expect(shows(s, 'token', { auth: 'token' })).toBe(true);
        expect(shows(s, 'token', { auth: 'approle' })).toBe(false);
        expect(shows(s, 'roleId', { auth: 'approle' })).toBe(true);
    });

    it('aws: sessionToken, endpoint and namePrefix are advanced; the keys hide when the server\'s credentials are used', () => {
        const s = awsSettingDefinitions();
        expect(s.map((f) => f.key)).toEqual(['region', 'accessKeyId', 'useServerCredentials', 'secretAccessKey', 'sessionToken', 'namePrefix', 'endpoint']);
        expect(advancedOf(s).sort()).toEqual(['endpoint', 'namePrefix', 'sessionToken']);
        for (const key of ['accessKeyId', 'secretAccessKey']) {
            expect(shows(s, key, { useServerCredentials: true }), key).toBe(false);
            expect(shows(s, key, { useServerCredentials: false }), key).toBe(true);
            expect(shows(s, key, {}), `${key} with the switch unset`).toBe(true);
        }
        expect(shows(s, 'region', { useServerCredentials: true })).toBe(true);
        expect(shows(s, 'useServerCredentials', {})).toBe(true);
    });

    it('azure: authorityHost, scope and separator are advanced', () => {
        const s = azureSettingDefinitions();
        expect(s.map((f) => f.key)).toEqual(['vaultUrl', 'tenantId', 'clientId', 'clientSecret', 'separator', 'authorityHost', 'scope']);
        expect(advancedOf(s).sort()).toEqual(['authorityHost', 'scope', 'separator']);
    });
});
