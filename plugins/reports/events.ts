import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

/** The events the reports plugin publishes (its event catalog entries). */
export const REPORTS_EVENTS: CliEventDeclaration[] = [
    { type: 'reports:export-ready', description: 'A handed-off export is ready (sent to the user who asked)', group: 'Reports', sample: { runId: 'r1', reportId: 'sales', format: 'pdf', name: 'sales.pdf' } },
    { type: 'reports:export-failed', description: 'A handed-off export failed (sent to the user who asked)', group: 'Reports', sample: { runId: 'r1', reportId: 'sales', format: 'pdf', error: 'boom' } },
    { type: 'reports:source-error', description: 'A report definition source failed to load', group: 'Reports', sample: { source: 'files', message: 'bad yaml' } },
];
