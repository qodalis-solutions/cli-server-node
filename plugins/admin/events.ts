import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the admin plugin publishes (its event catalog entries). */
export const ADMIN_EVENTS: CliEventDeclaration[] = [
    { type: 'log:entry', description: 'A server log line was captured', group: 'Admin', permission: 'logs:read', sample: { level: 'information', message: 'started' } },
    { type: 'console:extensions-changed', description: 'A Console plugin was installed, updated or removed', group: 'Admin', permission: 'admin:access' },
    { type: 'server:plugins-changed', description: 'A server plugin was installed, updated or removed', group: 'Admin', permission: 'admin:access' },
];
