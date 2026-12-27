import type { CliEventSubscriberDraft, CliEventSubscribersRegistrar } from '@qodalis/cli-server-abstractions';
import type { FlowsStore } from './store';

/** The most `flow-wait` entries one answer holds (contract 26.1). */
export const MAX_WAIT_SUBSCRIBERS = 200;
const READ = 'flows:read';

/**
 * What the groups `flows.triggers` and `flows.waits` do (contract 26.1), for `GET /events/subscribers`: one `flow` per enabled, published
 * flow with an event trigger, one `flow-wait` per flow and awaited type that has waiting runs. Read on every request; a caller without
 * `flows:read` sees the entries without the flow's id, title and link.
 */
export function registerFlowSubscribers(registrar: CliEventSubscribersRegistrar, store: () => FlowsStore, pluginTriggers: () => Array<{ id: string; name: string; patterns: string[] }> = () => []): () => void {
    const offTriggers = registrar.register('flows.triggers', async (): Promise<CliEventSubscriberDraft[]> => [
        ...(await store().listTriggerFlows())
            .filter((row) => row.trigger.type === 'trigger.event' && row.trigger.event)
            .map((row) => ({ kind: 'flow' as const, pattern: row.trigger.event as string, id: row.id, title: row.name, link: `/flows/${encodeURIComponent(row.id)}`, readPermission: READ })),
        // The flows with a trigger type another plugin adds (`trigger.task`) listen to the events that trigger names
        ...pluginTriggers().flatMap((flow) => flow.patterns.map((pattern) => ({ kind: 'flow' as const, pattern, id: flow.id, title: flow.name, link: `/flows/${encodeURIComponent(flow.id)}`, readPermission: READ }))),
    ]);
    const offWaits = registrar.register('flows.waits', async (): Promise<CliEventSubscriberDraft[]> =>
        (await store().eventWaitCounts(MAX_WAIT_SUBSCRIBERS)).map((w) => ({ kind: 'flow-wait' as const, pattern: w.type, id: w.flowId, title: w.flowName, link: `/flows/${encodeURIComponent(w.flowId)}`, count: w.count, readPermission: READ })),
    );
    return () => {
        offTriggers();
        offWaits();
    };
}
