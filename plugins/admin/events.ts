import { eventFields, type QdEventDeclaration } from '@qodalis/server-abstractions';

/** The events the admin plugin publishes (its event catalog entries). */
export const ADMIN_EVENTS: QdEventDeclaration[] = [
    { type: 'log:entry', description: 'A server log line was captured', group: 'Admin', audience: { permission: 'logs:read' }, local: true, triggers: false, sample: { level: 'information', message: 'started' }, schema: eventFields({ level: 'string', message: 'string', source: 'string', copy: 'string', instanceId: 'string' }) },
    { type: 'console:extensions-changed', description: 'A Console plugin was installed, updated or removed', group: 'Admin', audience: { permission: 'admin:access' }, schema: eventFields({ action: 'string', name: 'string', version: 'string', id: 'string' }) },
    { type: 'server:plugins-changed', description: 'A server plugin was installed, updated or removed', group: 'Admin', audience: { permission: 'admin:access' }, local: true, schema: eventFields({ action: 'string', name: 'string', version: 'string', id: 'string' }) },
];
