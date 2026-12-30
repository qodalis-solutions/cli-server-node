/** The registry of model providers: matching, the models cache and manual models. */
import { describe, expect, it } from 'vitest';
import type { QdResolvedConnection } from '@qodalis/server-abstractions';
import { AiProviders } from '../../plugins/ai/providers';
import { scriptedProvider } from '../../plugins/ai/testing/scripted-provider';
import type { AiCapabilities, AiModelInfo } from '../../plugins/ai/model';

const connection = (type = 'ai-test', name = 'main'): QdResolvedConnection => ({ name, type, kind: 'ai', settings: {} });
const caps = (over: Partial<AiCapabilities> = {}): AiCapabilities => ({ tools: true, parallelTools: true, streaming: true, images: true, files: true, reasoning: true, structuredOutput: true, promptCaching: true, contextWindow: 1000, maxOutput: 100, ...over });

describe('AiProviders', () => {
    it('finds the provider of a connection by its connection type', () => {
        const providers = new AiProviders();
        const p = scriptedProvider([]);
        providers.register(p);
        expect(providers.forConnection(connection('ai-test'))).toBe(p);
        expect(providers.forConnection(connection('ai-other'))).toBeUndefined();
    });

    it('refuses a second provider for one connection type', () => {
        const providers = new AiProviders();
        providers.register(scriptedProvider([]));
        expect(() => providers.register(scriptedProvider([]))).toThrow(/ai-test/);
    });

    it('lists the models of the provider; a manual model with the same id replaces the provider one', async () => {
        const providers = new AiProviders();
        providers.register(scriptedProvider([]));
        const manual: AiModelInfo[] = [{ id: 'test-model', title: 'Mine', capabilities: caps({ tools: false }), listed: 'manual' }, { id: 'extra', capabilities: caps(), listed: 'manual' }];
        const list = await providers.models(connection(), manual);
        expect(list.map((m) => [m.id, m.listed])).toEqual([['test-model', 'manual'], ['extra', 'manual']]);
        expect(list[0].capabilities.tools).toBe(false);
        const plain = await providers.models(connection(), []);
        expect(plain.map((m) => [m.id, m.listed])).toEqual([['test-model', 'table']]);
    });

    it('asks the provider once within ten minutes, again after them, and again after invalidate()', async () => {
        let now = 1_000_000;
        const providers = new AiProviders({ now: () => now });
        const p = scriptedProvider([]);
        let calls = 0;
        const inner = p.models.bind(p);
        p.models = (c) => (calls++, inner(c));
        providers.register(p);
        await providers.models(connection(), []);
        now += 9 * 60_000;
        await providers.models(connection(), []);
        expect(calls).toBe(1);
        // a manual list is applied on top of the cache, not cached with it
        expect((await providers.models(connection(), [{ id: 'm2', capabilities: caps(), listed: 'manual' }])).map((m) => m.id)).toEqual(['test-model', 'm2']);
        expect(calls).toBe(1);
        now += 2 * 60_000;
        await providers.models(connection(), []);
        expect(calls).toBe(2);
        providers.invalidate();
        await providers.models(connection(), []);
        expect(calls).toBe(3);
        // another connection has its own cache entry
        await providers.models(connection('ai-test', 'second'), []);
        expect(calls).toBe(4);
    });

    it('answers nothing for a connection without a provider', async () => {
        expect(await new AiProviders().models(connection('ai-none'), [])).toEqual([]);
    });
});
