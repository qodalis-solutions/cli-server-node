import type { CliConfigConnectionHook, CliConnectionUse } from '@qodalis/cli-server-abstractions';
import type { CliConfigRegistry } from '../config/cli-config-registry';
import type { CliConnections } from './cli-connections';

/** The part of a stored provider that tells which settings take a connection (`CliStoredConfigProvider.connectionSettings`; duck-typed, a plugin holds its own copy of the class). */
interface ConnectionSettingProvider {
    id: string;
    connectionSettings(): Array<{ section: string; key: string; value: string; connection: Parameters<CliConnections['resolveDeclared']>[0]; requiresRestart: boolean }>;
}

const hasConnectionSettings = (provider: unknown): provider is ConnectionSettingProvider => typeof (provider as Partial<ConnectionSettingProvider>)?.connectionSettings === 'function';

/** The settings that name the connection, or leave their value empty while it is the default of their kind. */
export function settingsUsingConnection(registry: CliConfigRegistry, connections: CliConnections, name: string): CliConnectionUse[] {
    const uses: CliConnectionUse[] = [];
    for (const provider of registry.providers) {
        if (!hasConnectionSettings(provider)) continue;
        for (const s of provider.connectionSettings()) {
            const explicit = s.value === name;
            const implicit = !explicit && s.value === '' && connections.resolveDeclared(s.connection, '')?.name === name;
            if (explicit || implicit) uses.push({ kind: 'setting', provider: provider.id, section: s.section, key: s.key, ...(s.requiresRestart ? { requiresRestart: true } : {}), ...(implicit ? { implicit: true as const } : {}) });
        }
    }
    return uses;
}

/** The connections service's part of the `connection` setting type: existence and kind on API writes, `resolved` in the entry. */
export function createConnectionHook(connections: CliConnections): CliConfigConnectionHook {
    return {
        check(declaration, value) {
            if (value === '' || value === 'none') return undefined;
            const record = connections.get(value);
            if (!record) return `there is no connection ${value}`;
            if (declaration.kind && record.kind !== declaration.kind) return `${value} is a ${record.kind} connection, this setting needs a ${declaration.kind} one`;
            if (declaration.types?.length && !declaration.types.includes(record.type)) return `${value} is a ${record.type} connection, this setting needs ${declaration.types.join(' or ')}`;
            return undefined;
        },
        resolve(declaration, value) {
            const resolved = connections.resolveDeclared(declaration, value);
            if (!resolved) return null;
            return { name: resolved.name, type: resolved.type, isDefault: connections.get(resolved.name)?.isDefault === true };
        },
    };
}
