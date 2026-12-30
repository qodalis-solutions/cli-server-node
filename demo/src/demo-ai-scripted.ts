import { AI_SERVICE, type AiChatEvent } from '../../plugins/ai/model';
import * as aiEntry from '../../plugins/ai/plugin';
import { scriptedProvider } from '../../plugins/ai/testing/scripted-provider';
import type { AiService } from '../../plugins/ai/service';

/**
 * The assistant with a scripted model, for trying its API without a provider (`QD_AI_SCRIPTED=1`, never the default).
 * Turn 1: reads `server_info` and answers. Turn 2: asks to change a setting (the person approves) and answers. Later turns: a short answer.
 */
const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const END_CALLS: AiChatEvent = { type: 'end', reason: 'tool-calls' };
const script = [
    [{ type: 'tool-call', callId: 'a1', name: 'server_info', args: {} }, END_CALLS],
    [{ type: 'text', delta: 'I read the server information: it answers.' }, END_STOP],
    [{ type: 'tool-call', callId: 'b1', name: 'config_set', args: { provider: 'custom', section: 'demo', changes: { greeting: 'hi' } } }, END_CALLS],
    [{ type: 'text', delta: 'The change was handled.' }, END_STOP],
    ...Array.from({ length: 20 }, () => [{ type: 'text', delta: 'Scripted answer.' }, END_STOP]),
] as AiChatEvent[][];

type Builder = { addConnectionType(t: unknown): unknown; addConnection(name: string, c: unknown): unknown; addPlugin(entry: unknown, options?: Record<string, unknown>): unknown; pluginServices: { get<T>(name: string): T | undefined } };

export const demoAiScripted = {
    configure(builder: Builder): void {
        builder.addConnectionType({ id: 'ai-test', title: 'Test model', kind: 'ai', fields: [] });
        builder.addConnection('assistant', { type: 'ai-test' });
        builder.addPlugin(aiEntry, { connection: 'assistant', model: 'test-model', tools: ['server_info', 'config_*'] });
    },
    async attach(builder: Builder): Promise<void> {
        for (let i = 0; i < 100; i++) {
            const service = builder.pluginServices.get<AiService>(AI_SERVICE);
            if (service) {
                service.registerProvider(scriptedProvider(script));
                return;
            }
            await new Promise((r) => setTimeout(r, 100));
        }
        console.error('[demo] the ai plugin did not start: no scripted provider');
    },
};
