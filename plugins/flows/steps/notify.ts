import { FlowStepError, type CliNotificationSeverity, type FlowStepContext, type FlowStepResult, type ICliNotifications } from '@qodalis/cli-server-abstractions';

export interface NotifyStepDeps {
    notifications: () => ICliNotifications | undefined;
}

/** `action.notify`: a system notification with the key `flows:<flowId>:<nodeId>`, so a second run updates it instead of adding one. */
export function createNotifyStep(deps: NotifyStepDeps): (ctx: FlowStepContext) => Promise<FlowStepResult> {
    return async (ctx) => {
        const notifications = deps.notifications();
        if (!notifications) throw new FlowStepError('step_unavailable', 'the server has no notifications service');
        const c = ctx.config;
        const key = `flows:${ctx.flow.id}:${ctx.nodeId}`;
        try {
            notifications.notify({
                key,
                kind: 'flows.notify',
                severity: (typeof c.severity === 'string' && c.severity ? c.severity : 'info') as CliNotificationSeverity,
                title: String(c.title ?? ''),
                message: String(c.message ?? ''),
                ...(typeof c.link === 'string' && c.link ? { link: c.link } : {}),
                ...(typeof c.requiredPermission === 'string' && c.requiredPermission ? { requiredPermission: c.requiredPermission } : {}),
                data: { flowId: ctx.flow.id, flowName: ctx.flow.name, runId: ctx.runId, nodeId: ctx.nodeId },
            });
        } catch (err) {
            throw new FlowStepError('step_error', err instanceof Error ? err.message : String(err));
        }
        return { port: 'out', output: { key } };
    };
}
