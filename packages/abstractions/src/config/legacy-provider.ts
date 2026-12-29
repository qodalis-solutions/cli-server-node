import type { IQdConfigStore, QdConfigStoredSection } from './config-store';

/**
 * The provider ids 3.0.0 stored its sections under (`qcli.secrets`), by the id they have now. A section with nothing under
 * the new id is read from the old one and copied (once; the old values stay as a backup), in whatever store holds them:
 * file, database or Redis.
 */
const OLD_PROVIDER_IDS: Readonly<Record<string, string>> = {
    'qd.secrets': 'qcli.secrets',
    'qd.data-sources': 'qcli.data-sources',
    'qd.connections': 'qcli.connections',
};

/** `store.read(provider, section)`, finding a section stored by 3.0.0 under the old provider id. */
export async function readUpgraded(store: IQdConfigStore, provider: string, section: string): Promise<QdConfigStoredSection> {
    const current = await store.read(provider, section);
    const old = OLD_PROVIDER_IDS[provider];
    if (!old || current.version !== 0 || Object.keys(current.values).length > 0) return current;
    const legacy = await store.read(old, section);
    if (Object.keys(legacy.values).length === 0) return current;
    try {
        return await store.write(provider, section, legacy.values, 0);
    } catch {
        // Another copy copied it first
        return store.read(provider, section);
    }
}
