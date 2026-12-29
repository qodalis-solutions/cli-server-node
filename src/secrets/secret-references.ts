import { CLI_SECRET_REFERENCE_REFUSAL, type CliConfigSettingDefinition, CliConfigValue } from '@qodalis/cli-server-abstractions';
import type { CliSecrets } from './cli-secrets';
import type { SecretPerson } from './secret-access';

/** What every refusal of a reference says to someone who is not an administrator: the secret is missing, hidden, not for them or not shareable. Nobody learns which. */
export const SECRET_REFERENCE_REFUSAL = CLI_SECRET_REFERENCE_REFUSAL;
/** What a field says when the address it is sent to changed and the stored credentials are not reused. */
export const ENDPOINT_CHANGED = 'enter it again: the address changed';

/** True when the name addresses an environment record (`name@env`), which a reference never resolves. */
export const namesEnvironment = (name: string): boolean => name.includes('@');

/**
 * Why a reference to a shared secret is refused, or undefined. `precise` is the reason of the owner of the reference (a connection's or a mount's own
 * checks: missing, managed, a plugin's, unreadable). A caller (a person) must also be allowed to `use` the secret by the rules of the vault; whoever is
 * not an administrator hears {@link SECRET_REFERENCE_REFUSAL} for every refusal, so a reference cannot tell a hidden secret from a missing one. Without a
 * caller (code of the server) the precise reason is returned.
 */
export function referenceProblem(vault: CliSecrets, name: string, caller: SecretPerson | undefined, precise: (name: string) => string | undefined): string | undefined {
    const reason = namesEnvironment(name) ? `there is no secret ${name}` : precise(name);
    if (!caller || caller.admin) return reason;
    if (reason !== undefined) return SECRET_REFERENCE_REFUSAL;
    return vault.permit(name, caller, 'use').allowed ? undefined : SECRET_REFERENCE_REFUSAL;
}

/** The effective value of a field: what is stored or sent, else its default. */
const effective = (f: CliConfigSettingDefinition, settings: Record<string, CliConfigValue>): string => {
    const v = settings[f.key];
    const x = v === undefined || v === null || v === '' ? f.default : v;
    return x === undefined || x === null ? '' : String(x);
};

/**
 * The secret fields whose stored value must not be reused because a field that names where credentials go differs from the saved record: the secret
 * fields of the saved record that the patch leaves alone (a field the patch sets, references or clears is already the request's own).
 */
export function secretsToEnterAgain(fields: readonly CliConfigSettingDefinition[], before: { settings: Record<string, CliConfigValue>; secrets: Record<string, unknown> }, after: Record<string, CliConfigValue>, patch: Record<string, unknown>): string[] {
    const moved = fields.some((f) => f.endpoint === true && f.type !== 'secret' && effective(f, before.settings) !== effective(f, after));
    if (!moved) return [];
    return fields.filter((f) => f.type === 'secret' && before.secrets[f.key] !== undefined && !(f.key in patch)).map((f) => f.key);
}
