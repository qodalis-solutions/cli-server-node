import { QdNotificationKeys, blockingPluginDependencies, pluginDependencyMessage, type QdRestartRequirement, type QdServerPluginState, type IQdNotifications } from '@qodalis/server-abstractions';

/** The permission the server's own notifications need (the Console's audience). */
export const SYSTEM_NOTIFICATION_PERMISSION = 'admin:access';

/** "Restart required" while changes wait for a restart; resolved once none do (after every start). */
export function syncRestartNotification(notifications: IQdNotifications, pending: readonly QdRestartRequirement[]): void {
    if (pending.length === 0) {
        notifications.resolve(QdNotificationKeys.RestartRequired);
        return;
    }
    notifications.notify({
        key: QdNotificationKeys.RestartRequired,
        kind: 'restart',
        severity: 'warning',
        title: pending.length === 1 ? 'Restart required: 1 change waits for a restart' : `Restart required: ${pending.length} changes wait for a restart`,
        message: pending.map((p) => p.description || p.id).join('\n').slice(0, 2000),
        link: '/',
        requiredPermission: SYSTEM_NOTIFICATION_PERMISSION,
        data: { pending: pending.map((p) => p.id) },
    });
}

/** The security warning while `allowAnonymousAdmin` is on; resolved when it is off. */
export function syncAnonymousAdminNotification(notifications: IQdNotifications, on: boolean): void {
    if (!on) {
        notifications.resolve(QdNotificationKeys.AnonymousAdmin);
        return;
    }
    notifications.notify({
        key: QdNotificationKeys.AnonymousAdmin,
        kind: 'security',
        severity: 'warning',
        title: 'Anyone can administer this server',
        message:
            'allowAnonymousAdmin is on and no sign-in protects the server: anyone who can reach it can install plugins (code that runs in the server), change its configuration and restart it. Protect it with the users plugin, or turn allowAnonymousAdmin off.',
        link: '/config',
        requiredPermission: SYSTEM_NOTIFICATION_PERMISSION,
    });
}

/**
 * "Plugin failed to load", "Plugin needs configuration" and "Plugin needs other plugins" from what this start loaded;
 * the notifications of plugins that load now (or are gone) are resolved.
 */
export function syncPluginNotifications(notifications: IQdNotifications, states: readonly QdServerPluginState[]): void {
    const failed: string[] = [];
    const needs: string[] = [];
    const dependencies: string[] = [];
    for (const s of states) {
        const pluginPath = `/plugins/${encodeURIComponent(s.package)}`;
        if (s.status === 'failed') {
            const key = `${QdNotificationKeys.PluginFailedPrefix}${s.name}`;
            failed.push(key);
            notifications.notify({
                key,
                kind: 'plugin',
                severity: 'error',
                title: `Plugin ${s.name} failed to load`,
                message: `${s.package}@${s.version}: ${s.error ?? 'unknown error'}`.slice(0, 2000),
                link: pluginPath,
                requiredPermission: SYSTEM_NOTIFICATION_PERMISSION,
                data: { plugin: s.name, package: s.package, version: s.version, source: s.source, error: s.error ?? null },
            });
        } else if (s.status === 'needs-configuration') {
            const key = `${QdNotificationKeys.PluginNeedsConfigurationPrefix}${s.name}`;
            needs.push(key);
            const missing = s.missing ?? [];
            notifications.notify({
                key,
                kind: 'plugin',
                severity: 'warning',
                title: `Plugin ${s.name} needs configuration`,
                message: `Set ${missing.length ? missing.join(', ') : 'its required settings'}, then restart the server.`,
                link: `/config?${new URLSearchParams({ provider: s.settings ?? s.name })}`,
                requiredPermission: SYSTEM_NOTIFICATION_PERMISSION,
                data: { plugin: s.name, package: s.package, version: s.version, source: s.source, missing },
            });
        } else if (s.status === 'needs-dependencies') {
            const key = `${QdNotificationKeys.PluginNeedsDependenciesPrefix}${s.name}`;
            dependencies.push(key);
            // Only what blocks it: an optional plugin that is absent is no problem
            const problems = blockingPluginDependencies(s.dependencies ?? []);
            notifications.notify({
                key,
                kind: 'plugin',
                severity: 'warning',
                title: `Plugin ${s.name} needs other plugins`,
                message: (problems.map((d) => d.message ?? pluginDependencyMessage(d)).join('\n') || 'A plugin it requires did not load.').slice(0, 2000),
                link: pluginPath,
                requiredPermission: SYSTEM_NOTIFICATION_PERMISSION,
                data: { plugin: s.name, package: s.package, version: s.version, source: s.source, dependencies: problems.slice(0, 20) },
            });
        }
    }
    notifications.resolveMissing(QdNotificationKeys.PluginFailedPrefix, failed);
    notifications.resolveMissing(QdNotificationKeys.PluginNeedsConfigurationPrefix, needs);
    notifications.resolveMissing(QdNotificationKeys.PluginNeedsDependenciesPrefix, dependencies);
}
