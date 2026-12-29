import type { IQdConfigStore, QdConfigStoredSection } from './config-store';
import { QdConfigConflictError } from './config-types';
import { rewriteDocument } from './stored-names';

/**
 * The provider ids 3.0.0 stored its sections under (`qcli.secrets`), by the id they have now. A section stored under the old id moves to the
 * new one the first time it is read (the database stores move at the upgrade, with the rest of the stored names), in whatever store holds
 * it: file or Redis. The new id wins when both have the section; the old values are then removed.
 */
const OLD_PROVIDER_IDS: Readonly<Record<string, string>> = {
    'qd.secrets': 'qcli.secrets',
    'qd.data-sources': 'qcli.data-sources',
    'qd.connections': 'qcli.connections',
};

/** `store.read(provider, section)`, moving a section stored by 3.0.0 under the old provider id to the new one. */
export async function readUpgraded(store: IQdConfigStore, provider: string, section: string): Promise<QdConfigStoredSection> {
    const current = await store.read(provider, section);
    const old = OLD_PROVIDER_IDS[provider];
    if (!old) return current;
    const legacy = await store.read(old, section);
    const keys = Object.keys(legacy.values);
    if (keys.length === 0) return current;
    let result = current;
    if (current.version === 0 && Object.keys(current.values).length === 0) {
        try {
            result = await store.write(provider, section, legacy.values, 0);
        } catch (err) {
            if (!(err instanceof QdConfigConflictError)) return legacy; // not written: keep the old section, the next read retries
            // Another start moved it first: remove the old section only when the new id holds values
            result = await store.read(provider, section);
            if (Object.keys(result.values).length === 0) return legacy;
        }
    }
    await store.write(old, section, Object.fromEntries(keys.map((k) => [k, null])), legacy.version).catch(() => undefined);
    return result;
}

/** Permission names removed in 3.1.0, by the ones that replace them (the same list in the Python and .NET servers). */
export const REMOVED_PERMISSION_NAMES: Readonly<Record<string, string>> = { 'dashboard:install': 'console:install', 'dashboard:*': 'console:*' };

/** A stored JSON value as a copy with the removed permission names renamed under the keys `permission` and `permissions` only (anything else stays as written). */
export function renameRemovedPermissions<T>(value: T): T {
    const copy = structuredClone(value);
    rewriteDocument(copy);
    return copy;
}
