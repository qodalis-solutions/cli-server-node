import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the server itself publishes (the catalog's `core` source). */
export const CORE_EVENT_DECLARATIONS: readonly CliEventDeclaration[] = [
    {
        type: 'command:executed',
        description: 'A command ran through /execute, /execute/stream or an MCP command tool',
        group: 'Commands',
        permission: 'audit:read',
        sample: { command: 'echo', success: true, durationMs: 12, userId: 'u1' },
    },
    {
        type: 'fs:changed',
        description: 'A file or folder changed through the filesystem API or MCP',
        group: 'Files',
        permission: 'files:read',
        sample: { action: 'upload', path: '/docs/a.txt' },
    },
    {
        type: 'config:changed',
        description: 'A setting changed (API, config command or MCP)',
        group: 'Config',
        permission: 'config:read',
        sample: { provider: 'server', section: 'general', keys: ['name'], version: 3, requiresRestart: false },
    },
    {
        type: 'notification:changed',
        description: 'A system notification was added, changed, read, dismissed or resolved',
        group: 'Server',
        sample: { action: 'created', id: 'n_1', key: 'restart-required' },
    },
    {
        type: 'server:restart-required',
        description: 'A change needs a restart of the server to take effect',
        group: 'Server',
        permission: 'admin:access',
        sample: { pending: [] },
    },
    {
        type: 'server:restarting',
        description: 'The server is restarting now (an administrator asked for it)',
        group: 'Server',
        permission: 'admin:access',
        sample: { by: 'root', pending: [], mode: 'supervisor' },
    },
];
