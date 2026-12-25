import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the server itself publishes (the catalog's `core` source). */
export const CORE_EVENT_DECLARATIONS: readonly CliEventDeclaration[] = [
    {
        type: 'command:executed',
        description: 'A command ran through /execute, /execute/stream or an MCP command tool',
        group: 'Commands',
        audience: { permission: 'audit:read' },
        triggers: false,
        schema: eventFields({ command: 'string', success: 'boolean', durationMs: 'integer', userId: 'string' }),
        sample: { command: 'echo', success: true, durationMs: 12, userId: 'u1' },
    },
    {
        type: 'fs:changed',
        description: 'A file or folder changed through the filesystem API or MCP',
        group: 'Files',
        audience: { permission: 'files:read' },
        schema: eventFields({ action: 'string', path: 'string', newPath: 'string' }),
        sample: { action: 'upload', path: '/docs/a.txt' },
    },
    {
        type: 'events:types-changed',
        description: 'A custom event type was created, changed or deleted: every copy reads the types again',
        group: 'Events',
        audience: 'internal',
        triggers: false,
        history: false,
    },
    {
        type: 'events:group-changed',
        description: 'An event group was paused or resumed (RabbitMQ): the other copies read the group states again at once',
        group: 'Events',
        audience: 'internal',
        triggers: false,
        history: false,
    },
    {
        type: 'config:changed',
        description: 'A setting changed (API, config command or MCP)',
        group: 'Config',
        audience: { permission: 'config:read' },
        schema: eventFields({ provider: 'string', section: 'string', keys: 'array', version: 'string', requiresRestart: 'boolean', store: 'string', user: 'string' }),
        sample: { provider: 'server', section: 'general', keys: ['name'], version: 3, requiresRestart: false },
    },
    {
        type: 'notification:changed',
        description: 'A system notification was added, changed, read, dismissed or resolved',
        group: 'Server',
        // Each socket is told what it may see: the personalizer drops a notification the caller's permissions do not cover
        audience: 'authenticated',
        schema: eventFields({ action: 'string', id: 'string', key: 'string', item: 'object', unreadCount: 'integer' }),
        sample: { action: 'created', id: 'n_1', key: 'restart-required' },
    },
    {
        type: 'server:restart-required',
        description: 'A change needs a restart of the server to take effect',
        group: 'Server',
        audience: { permission: 'admin:access' },
        local: true,
        schema: eventFields({ pending: 'array' }),
        sample: { pending: [] },
    },
    {
        type: 'server:restarting',
        description: 'The server is restarting now (an administrator asked for it)',
        group: 'Server',
        audience: { permission: 'admin:access' },
        schema: eventFields({ by: 'string', pending: 'array', mode: 'string' }),
        sample: { by: 'root', pending: [], mode: 'supervisor' },
    },
];
