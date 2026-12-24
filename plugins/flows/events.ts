import type { CliEventDeclaration } from '@qodalis/cli-server-abstractions';

const RUN = { flowId: 'f1', name: 'big-orders', runId: 'r1', status: 'completed' };

/** The events the flows plugin publishes (its event catalog entries; source `flows`). */
export const FLOWS_EVENTS: CliEventDeclaration[] = [
    { type: 'flow:created', description: 'A flow was created or duplicated', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders' } },
    { type: 'flow:updated', description: 'A flow draft was saved or restored', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders' } },
    { type: 'flow:deleted', description: 'A flow was deleted', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders' } },
    { type: 'flow:published', description: 'A version of a flow was published', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders', version: 2 } },
    { type: 'flow:enabled', description: 'A flow was enabled: its automatic triggers act', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders' } },
    { type: 'flow:disabled', description: 'A flow was disabled', group: 'Flows', permission: 'flows:read', sample: { flowId: 'f1', name: 'big-orders' } },
    { type: 'flow:run-started', description: 'A run of a flow started', group: 'Flows', permission: 'flows:read', sample: { ...RUN, status: 'running' } },
    { type: 'flow:run-waiting', description: 'A run is waiting (a wait step or a retry)', group: 'Flows', permission: 'flows:read', sample: { ...RUN, status: 'waiting' } },
    { type: 'flow:run-completed', description: 'A run completed', group: 'Flows', permission: 'flows:read', sample: RUN },
    { type: 'flow:run-failed', description: 'A run failed or timed out (status failed or timed_out)', group: 'Flows', permission: 'flows:read', sample: { ...RUN, status: 'failed', error: { code: 'command_failed', message: 'exit 1', nodeId: 'notify' } } },
    { type: 'flow:run-cancelled', description: 'A run was cancelled', group: 'Flows', permission: 'flows:read', sample: { ...RUN, status: 'cancelled' } },
    { type: 'flow:task-created', description: 'A task for people was created (a flow waits for someone)', group: 'Flows', permission: 'flows:tasks', sample: { taskId: 't1', runId: 'r1', flowName: 'refunds', title: 'Approve the refund of 120' } },
    { type: 'flow:task-claimed', description: 'A person claimed a task', group: 'Flows', permission: 'flows:tasks', sample: { taskId: 't1', runId: 'r1', flowName: 'refunds', claimedBy: { id: 'u1', name: 'ann' } } },
    { type: 'flow:task-completed', description: 'A person completed a task with an outcome', group: 'Flows', permission: 'flows:tasks', sample: { taskId: 't1', runId: 'r1', flowName: 'refunds', outcome: 'approve', completedBy: { id: 'u1', name: 'ann' } } },
    { type: 'flow:task-expired', description: 'A task passed its due time unanswered', group: 'Flows', permission: 'flows:tasks', sample: { taskId: 't1', runId: 'r1', flowName: 'refunds' } },
    { type: 'flow:task-cancelled', description: 'A task was cancelled (by an administrator or because its run ended)', group: 'Flows', permission: 'flows:tasks', sample: { taskId: 't1', runId: 'r1', flowName: 'refunds' } },
    { type: 'flow:action-created', description: 'A custom action was created', group: 'Flows', permission: 'flows:read', sample: { name: 'create_ticket', type: 'custom.create_ticket' } },
    { type: 'flow:action-updated', description: 'A custom action was changed', group: 'Flows', permission: 'flows:read', sample: { name: 'create_ticket', type: 'custom.create_ticket', revision: 2 } },
    { type: 'flow:action-deleted', description: 'A custom action was deleted', group: 'Flows', permission: 'flows:read', sample: { name: 'create_ticket', type: 'custom.create_ticket' } },
    { type: 'flow:source-error', description: 'A flow definition source failed to load', group: 'Flows', permission: 'flows:admin', sample: { source: 'files', detail: 'flows/a.flow.yaml', message: 'line 3, column 1: bad key' } },
];
