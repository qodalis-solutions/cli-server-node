import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the admin plugin publishes (its event catalog entries). */
export const ADMIN_EVENTS: CliEventDeclaration[] = [
    { type: 'log:entry', description: 'A server log line was captured', group: 'Admin', audience: { permission: 'logs:read' }, local: true, triggers: false, sample: { level: 'information', message: 'started' }, schema: eventFields({ level: 'string', message: 'string', source: 'string', copy: 'string', instanceId: 'string' }) },
    { type: 'log:remote', description: 'A warning or error line of another copy of the server, forwarded so the logs page shows it with the copy\'s name (at most 20 per second per copy)', group: 'Admin', audience: 'internal', triggers: false, history: false },
    { type: 'console:extensions-changed', description: 'A Console plugin was installed, updated or removed', group: 'Admin', audience: { permission: 'admin:access' }, schema: eventFields({ action: 'string', name: 'string', version: 'string', id: 'string' }) },
    { type: 'dashboard:extensions-changed', description: 'Legacy name of console:extensions-changed, still published for old Console builds', group: 'Admin', audience: { permission: 'admin:access' }, schema: eventFields({ action: 'string', name: 'string', version: 'string', id: 'string' }) },
    { type: 'server:plugins-changed', description: 'A server plugin was installed, updated or removed', group: 'Admin', audience: { permission: 'admin:access' }, local: true, schema: eventFields({ action: 'string', name: 'string', version: 'string', id: 'string' }) },
];
