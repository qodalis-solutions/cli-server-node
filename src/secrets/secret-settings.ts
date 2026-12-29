import {
    CliConfigValidationError,
    CliSecretError,
    isCliConfigWriter,
    isSecretReference,
    secretReference,
    secretReferenceName,
    type CliConfigSecretRefValue,
    type CliConfigContext,
    type CliConfigSecretResolver,
    type ICliConfigProvider,
} from '@qodalis/cli-server-abstractions';
import type { CliConfigRegistry } from '../config/cli-config-registry';
import type { SecretPerson } from './secret-access';
import { referenceProblem } from './secret-references';
import type { CliPlainTextSetting, CliSecretUse, CliSecrets, SecretRenameRewriter } from './cli-secrets';

/** A secret setting as a stored provider reports it (`CliStoredConfigProvider.storedSecrets`). */
interface StoredSecretProvider extends ICliConfigProvider {
    storedSecrets(): Array<{ section: string; key: string; stored: string }>;
    ready?(): Promise<void>;
}

function isStoredSecretProvider(provider: unknown): provider is StoredSecretProvider {
    return typeof (provider as Partial<StoredSecretProvider>)?.storedSecrets === 'function';
}

/** The person who saves a setting, as the rules of the vault judge them (an administrator when they hold `secrets:admin`). */
function personOfConfigContext(context: CliConfigContext): SecretPerson {
    const c = context.caller;
    return {
        kind: 'person',
        ...(c?.userId ? { userId: c.userId } : {}),
        ...(c?.userName ? { userName: c.userName } : {}),
        ...(c?.groups ? { groups: [...c.groups] } : {}),
        ...(c?.tokenId ? { tokenId: c.tokenId } : {}),
        admin: context.hasPermission('secrets:admin'),
    };
}

/** The managed secret that holds the value of a secret setting: `config:<provider>:<section>:<key>`. */
export function managedSettingSecretName(provider: string, section: string, key: string): string {
    return `config:${provider}:${section}:${key}`;
}

/**
 * Keeps secret settings in the vault: a literal becomes the managed secret of its setting (owner none, managed), the config store keeps the
 * reference; `{ secretRef }` points at a shared secret. Settings resolve through the unscoped service. Where the vault cannot take a
 * value (a shared settings store without a master key) the literal is stored as it always was.
 */
export function createConfigSecretResolver(secrets: CliSecrets): CliConfigSecretResolver {
    // A setting's read of a secret is counted as the consumer `setting:<provider>/<section>/<key>` (a caller that does not say which setting: `setting`)
    return {
        resolve: (stored, setting) => {
            if (setting?.probe) return secrets.resolveSync(stored);
            return secrets.use(setting ? `setting:${setting.provider}/${setting.section}/${setting.key}` : 'setting').resolveSync(stored);
        },
        check(reference, context) {
            // A setting may point at one field of a typed secret: `prod/db#password`
            const name = reference.includes('#') ? reference.slice(0, reference.indexOf('#')) : reference;
            const caller = context ? personOfConfigContext(context) : undefined;
            return referenceProblem(secrets, name, caller, (n) => {
                const info = secrets.describeSync(n);
                if (!info) return `there is no secret ${n}`;
                if (info.managed) return `${n} is managed by the server and cannot be used by another setting`;
                if (info.owner !== null) return `${n} belongs to the plugin ${info.owner}`;
                if (!info.readable) return `${n} cannot be read with this server's keys (it needs ${info.kid})`;
                return undefined;
            });
        },
        async store(provider, section, key, value: string | CliConfigSecretRefValue | null) {
            const managed = managedSettingSecretName(provider, section, key);
            const dropManaged = async (): Promise<void> => {
                if (secrets.describeSync(managed)) await secrets.delete(managed);
            };
            if (value === null || value === '') {
                await dropManaged();
                return value;
            }
            if (typeof value !== 'string') {
                await dropManaged();
                return secretReference(value.secretRef);
            }
            if (!secrets.status().writable) return value;
            try {
                await secrets.set(managed, value, { owner: null, managed: true, description: `Setting ${provider}.${section}.${key}` });
            } catch (err) {
                if (err instanceof CliSecretError && err.code === 'invalid') throw new CliConfigValidationError({ [key]: err.message });
                throw err;
            }
            return secretReference(managed);
        },
    };
}

/** What the config store holds for each secret setting of every stored provider. */
function stored(registry: CliConfigRegistry): Array<{ provider: StoredSecretProvider; section: string; key: string; stored: string }> {
    const all: Array<{ provider: StoredSecretProvider; section: string; key: string; stored: string }> = [];
    for (const provider of registry.providers) {
        if (!isStoredSecretProvider(provider)) continue;
        for (const entry of provider.storedSecrets()) all.push({ provider, ...entry });
    }
    return all;
}

/** The settings whose store holds a reference to the secret. */
export function settingsUsing(registry: CliConfigRegistry, name: string): CliSecretUse[] {
    return stored(registry)
        .filter((s) => isSecretReference(s.stored) && secretReferenceName(s.stored) === name)
        .map((s) => ({ kind: 'setting' as const, provider: s.provider.id, section: s.section, key: s.key }));
}

/** Points the settings that refer to a renamed shared secret (`name` or `name#field`) at its new name; `undo` puts the old references back. */
export function settingsRenameRewriter(registry: CliConfigRegistry): SecretRenameRewriter {
    return async (renames) => {
        await registry.ready().catch(() => undefined);
        const done: Array<{ provider: StoredSecretProvider; section: string; key: string; before: string }> = [];
        const write = async (provider: StoredSecretProvider, section: string, key: string, reference: string): Promise<void> => {
            if (!isCliConfigWriter(provider)) throw new Error(`${provider.id} cannot be changed`);
            await provider.update(section, { [key]: { secretRef: reference } } as never, undefined, { hasPermission: () => true });
        };
        const undo = async (): Promise<void> => {
            for (const d of done.reverse()) await write(d.provider, d.section, d.key, secretReferenceName(d.before)).catch(() => undefined);
        };
        try {
            for (const s of stored(registry)) {
                if (!isSecretReference(s.stored)) continue;
                const ref = secretReferenceName(s.stored);
                const hash = ref.indexOf('#');
                const base = hash < 0 ? ref : ref.slice(0, hash);
                const to = renames.get(base);
                if (!to) continue;
                await write(s.provider, s.section, s.key, `${to}${hash < 0 ? '' : ref.slice(hash)}`);
                done.push({ provider: s.provider, section: s.section, key: s.key, before: s.stored });
            }
        } catch (err) {
            await undo();
            throw err;
        }
        return { updated: done.length, kind: 'settings', undo };
    };
}

/** The secret settings that hold a literal (not a reference) in their store. */
export async function findPlainTextSettings(registry: CliConfigRegistry): Promise<CliPlainTextSetting[]> {
    await registry.ready().catch(() => undefined);
    return stored(registry)
        .filter((s) => !isSecretReference(s.stored))
        .map((s) => ({ provider: s.provider.id, section: s.section, key: s.key }));
}

/** Writes each plain-text secret setting again, which moves it into the vault (the rule of a new write); one that fails is counted and left as it is. */
export async function migratePlainTextSettings(registry: CliConfigRegistry, secrets: CliSecrets): Promise<{ moved: number; failed: number }> {
    await registry.ready().catch(() => undefined);
    const plain = stored(registry).filter((s) => !isSecretReference(s.stored));
    if (plain.length === 0) return { moved: 0, failed: 0 };
    if (!secrets.status().writable) return { moved: 0, failed: plain.length };
    let moved = 0;
    let failed = 0;
    for (const s of plain) {
        try {
            if (!isCliConfigWriter(s.provider)) throw new Error('read-only');
            await s.provider.update(s.section, { [s.key]: s.stored }, undefined, { hasPermission: () => true });
            moved++;
        } catch {
            failed++;
        }
    }
    return { moved, failed };
}

export { secretReferenceName };
