import { eventFields, type CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the reports plugin publishes (its event catalog entries). */
export const REPORTS_EVENTS: CliEventDeclaration[] = [
    { type: 'reports:export-ready', description: 'A handed-off export is ready (sent to the user who asked)', group: 'Reports', audience: { permission: 'reports:admin', user: true }, schema: eventFields({ runId: 'string', reportId: 'string', format: 'string', name: 'string', user: 'string' }), sample: { runId: 'r1', reportId: 'sales', format: 'pdf', name: 'sales.pdf', user: 'ann' } },
    { type: 'reports:export-failed', description: 'A handed-off export failed (sent to the user who asked)', group: 'Reports', audience: { permission: 'reports:admin', user: true }, schema: eventFields({ runId: 'string', reportId: 'string', format: 'string', error: 'string', user: 'string' }), sample: { runId: 'r1', reportId: 'sales', format: 'pdf', error: 'boom', user: 'ann' } },
    { type: 'reports:source-error', description: 'A report definition source failed to load', group: 'Reports', audience: { permission: 'reports:admin' }, schema: eventFields({ source: 'string', message: 'string', startup: 'boolean' }), sample: { source: 'files', message: 'bad yaml', startup: false } },
    { type: 'reports.schedules.changed', description: 'The report schedules changed: every copy looks at them again', group: 'Reports', audience: 'internal', local: false, triggers: false },
];
