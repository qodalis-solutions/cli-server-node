/**
 * The names a 3.0.0 server stored and the 3.1.0 upgrade rewrites, in one place. The rule, the same in the three servers
 * (fixtures/upgrade/stored-names.json): only a field whose whole value is a name the server assigned is rewritten, matched from
 * the start of the value; JSON fields are parsed and only the keys `event`, `permission` and `permissions` are rewritten; the
 * payload of an event and text an author wrote are never changed. The old spellings are kept here on purpose (scripts/check-names.allow).
 */

/** The event source of 3.0.0 (`qcli/users`) and its new prefix. */
const OLD_SOURCE_PREFIX = 'qcli/';
const NEW_SOURCE_PREFIX = 'qd/';
/** Official npm packages of 3.0.0: the plugins, the core and the abstractions (`@qodalis/cli-server-jobs` is a web CLI plugin and keeps its name). */
const OLD_NPM_PREFIXES: ReadonlyArray<readonly [string, string]> = [
    ['@qodalis/cli-server-plugin-', '@qodalis/server-plugin-'],
    ['@qodalis/cli-server-node', '@qodalis/server-node'],
    ['@qodalis/cli-server-abstractions', '@qodalis/server-abstractions'],
    ['qodalis-cli-server', 'qodalis-server'],
];
const OLD_DOTNET = 'Qodalis.Cli';
const OLD_ORIGIN = 'embedded.qodalis.cli';

/** An event `source` (or a package name stored as one) of 3.0.0 under its new name; any other value as it is. */
export function previousSource(value: string): string {
    if (value.startsWith(OLD_SOURCE_PREFIX)) return NEW_SOURCE_PREFIX + value.slice(OLD_SOURCE_PREFIX.length);
    for (const [old, next] of OLD_NPM_PREFIXES) if (value.startsWith(old)) return next + value.slice(old.length);
    if (value === OLD_DOTNET || value.startsWith(`${OLD_DOTNET}.`)) return `Qodalis.Server${value.slice(OLD_DOTNET.length)}`;
    return value;
}

/** A code source id of 3.0.0 (`embedded.qodalis.cli.plugin.tasks`) under its new name. */
export function previousOriginSource(value: string): string {
    return value === OLD_ORIGIN || value.startsWith(`${OLD_ORIGIN}.`) ? `embedded.qodalis.server${value.slice(OLD_ORIGIN.length)}` : value;
}

/** A permission of 3.0.0 under its new name: the resource `dashboard` is `console` now (`dashboard:install`, `dashboard:*`); any other as it is. */
export function previousPermission(permission: string): string {
    const trimmed = permission.trim();
    const colon = trimmed.indexOf(':');
    const resource = colon < 0 ? trimmed : trimmed.slice(0, colon);
    return resource.toLowerCase() === 'dashboard' ? `console${trimmed.slice(resource.length)}` : permission;
}

/** An event type or pattern of 3.0.0 under its new name (`dashboard:extensions-changed`); others as they are. */
export function previousEventType(type: string): string {
    return previousPermission(type);
}

/** A config provider id of 3.0.0 (`qcli.secrets`) under its new name; others as they are. */
export function previousConfigProvider(provider: string): string {
    return provider.startsWith('qcli.') ? `qd.${provider.slice('qcli.'.length)}` : provider;
}

/**
 * Rewrites, in place, the names inside a parsed stored document: every string of a `permissions` array and of a `permission` property is a
 * permission, every `event` property an event type; nothing else. Answers whether it changed anything.
 */
export function rewriteDocument(node: unknown): boolean {
    let changed = false;
    if (Array.isArray(node)) {
        for (const item of node) changed = rewriteDocument(item) || changed;
    } else if (node && typeof node === 'object') {
        const o = node as Record<string, unknown>;
        for (const key of Object.keys(o)) {
            const value = o[key];
            if (typeof value === 'string' && (key === 'permission' || key === 'event')) {
                const renamed = key === 'permission' ? previousPermission(value) : previousEventType(value);
                if (renamed !== value) {
                    o[key] = renamed;
                    changed = true;
                }
            } else if (key === 'permissions' && Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    const p = value[i];
                    if (typeof p === 'string' && previousPermission(p) !== p) {
                        value[i] = previousPermission(p);
                        changed = true;
                    }
                }
            } else changed = rewriteDocument(value) || changed;
        }
    }
    return changed;
}

/** The text of a stored JSON document with {@link rewriteDocument} applied; the same text when nothing changes or it is not JSON. */
export function rewriteDocumentText(json: string): string {
    try {
        const node: unknown = JSON.parse(json);
        return rewriteDocument(node) ? JSON.stringify(node) : json;
    } catch {
        return json;
    }
}

/** The text of a stored JSON array of permissions (a group's, an API token's scopes) with each string renamed; the same text when nothing changes or it is not an array. */
export function rewritePermissionListText(json: string): string {
    try {
        const node: unknown = JSON.parse(json);
        if (!Array.isArray(node)) return rewriteDocumentText(json);
        let changed = false;
        const next = node.map((p) => {
            if (typeof p !== 'string' || previousPermission(p) === p) return p;
            changed = true;
            return previousPermission(p);
        });
        return changed ? JSON.stringify(next) : json;
    } catch {
        return json;
    }
}
