import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import type { AiCapabilities, AiChatEvent, AiChatRequest, AiModelInfo, IQdAiProvider } from '../model';

/** One answer of the script: the events of a call, a function of the request that gives them, or an error to throw. */
export type ScriptStep = AiChatEvent[] | ((request: AiChatRequest) => AiChatEvent[]) | Error;

const CAPABILITIES: AiCapabilities = {
    tools: true, parallelTools: true, streaming: true, images: true, files: true, reasoning: true, structuredOutput: true, promptCaching: true, contextWindow: 100_000, maxOutput: 8192,
};

/**
 * A provider that answers from a script, one step per `chat` call (type `test`, connection type `ai-test`, one model `test-model` with every capability).
 * `requests` keeps every request it got. For the tests of the core and of the provider plugins: no network.
 */
export function scriptedProvider(script: ScriptStep[]): IQdAiProvider & { requests: AiChatRequest[] } {
    const steps = [...script];
    const requests: AiChatRequest[] = [];
    const model: AiModelInfo = { id: 'test-model', title: 'Test model', capabilities: { ...CAPABILITIES }, listed: 'table' };
    return {
        type: 'test',
        title: 'Scripted test provider',
        connectionType: 'ai-test',
        requests,
        models: async (_connection: QdResolvedConnection) => [model],
        async *chat(request: AiChatRequest, _connection: QdResolvedConnection, signal: AbortSignal) {
            requests.push(request);
            const step = steps.shift();
            if (step === undefined) throw new Error('the script has no step for this call');
            if (step instanceof Error) throw step;
            for (const event of typeof step === 'function' ? step(request) : step) {
                if (signal.aborted) return;
                yield event;
            }
        },
    };
}
