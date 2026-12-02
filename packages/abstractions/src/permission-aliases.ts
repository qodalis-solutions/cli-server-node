/**
 * Permission names that changed: the resource `dashboard` is the old name of `console` (the admin UI became the
 * Qodalis Console), so `dashboard:install` and `console:install` (and `dashboard:*` / `console:*`) are the same
 * permission wherever one is checked or granted. Stored grants (users' groups, API tokens, a host's own lists)
 * keep their old names and keep working.
 */
const RESOURCE_ALIASES: Readonly<Record<string, string>> = { dashboard: 'console' };

/** The permission the Console's marketplace needs to install, update and remove Console plugins. */
export const CONSOLE_INSTALL_PERMISSION = 'console:install';
/** @deprecated Use {@link CONSOLE_INSTALL_PERMISSION}; equivalent to it. */
export const DASHBOARD_INSTALL_PERMISSION = 'dashboard:install';

/**
 * The canonical form of a permission for matching: trimmed, lower case, an old resource name replaced by the new
 * one (`dashboard:install` -> `console:install`, `Dashboard:*` -> `console:*`).
 */
export function canonicalCliPermission(permission: string): string {
    const p = permission.trim().toLowerCase();
    const colon = p.indexOf(':');
    const resource = colon < 0 ? p : p.slice(0, colon);
    const alias = RESOURCE_ALIASES[resource];
    return alias === undefined ? p : alias + (colon < 0 ? '' : p.slice(colon));
}

/**
 * Every name of a permission, the given one first: `console:install` -> `['console:install', 'dashboard:install']`,
 * `dashboard:install` -> `['dashboard:install', 'console:install']`, `jobs:read` -> `['jobs:read']`. For checks
 * against code that matches names exactly (a host's auth adapter).
 */
export function equivalentCliPermissions(permission: string): string[] {
    const p = permission.trim();
    const lower = p.toLowerCase();
    const colon = lower.indexOf(':');
    const resource = colon < 0 ? lower : lower.slice(0, colon);
    const rest = colon < 0 ? '' : lower.slice(colon);
    const names = [p];
    for (const [old, current] of Object.entries(RESOURCE_ALIASES)) {
        if (resource === old) names.push(current + rest);
        else if (resource === current) names.push(old + rest);
    }
    return names;
}

/**
 * The list with the new name of every permission granted under an old one added after it (`dashboard:install` ->
 * also `console:install`), so lists sent to the Console name what it checks. Order and the other entries are kept.
 */
export function withCliPermissionAliases(permissions: readonly string[]): string[] {
    const out = [...permissions];
    const seen = new Set(permissions.map((p) => (typeof p === 'string' ? p.trim().toLowerCase() : '')));
    for (const p of permissions) {
        if (typeof p !== 'string') continue;
        const canonical = canonicalCliPermission(p);
        if (!seen.has(canonical)) {
            seen.add(canonical);
            out.push(canonical);
        }
    }
    return out;
}
