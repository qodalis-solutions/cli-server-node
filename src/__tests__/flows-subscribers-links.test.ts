/** Servers percent-encode ids in the links they build (contract 32): a link is a path inside the Console. */
import { describe, it, expect } from 'vitest';
import type { CliEventSubscriberDraft } from '@qodalis/cli-server-abstractions';
import { registerFlowSubscribers } from '../../plugins/flows/subscribers';
import type { FlowsStore } from '../../plugins/flows/store';

describe('links of flow subscribers', () => {
    it('encode the flow id', async () => {
        const providers = new Map<string, () => Promise<CliEventSubscriberDraft[]>>();
        const store = {
            listTriggerFlows: async () => [{ id: 'a/b?c#d', name: 'n', trigger: { type: 'trigger.event', event: 'x:*' } }],
            eventWaitCounts: async () => [{ flowId: '../x y', flowName: 'w', type: 'x:y', count: 1 }],
        } as unknown as FlowsStore;
        registerFlowSubscribers({ register: (group: string, fn: () => Promise<CliEventSubscriberDraft[]>) => (providers.set(group, fn), () => undefined) } as never, () => store);
        expect((await providers.get('flows.triggers')!())[0].link).toBe('/flows/a%2Fb%3Fc%23d');
        expect((await providers.get('flows.waits')!())[0].link).toBe('/flows/..%2Fx%20y');
    });
});
