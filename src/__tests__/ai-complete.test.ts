/** The service `ai` for other plugins (spec 4.4): `complete` and `capabilities`. */
import { afterEach, describe, expect, it } from 'vitest';
import type { AiChatEvent, AiChatRequest } from '../../plugins/ai/model';
import { AiCapabilityError } from '../../plugins/ai/model';
import { AiError } from '../../plugins/ai/turn';
import { apiServer, stopServers } from './ai-api-helpers';

afterEach(stopServers);

const END_STOP: AiChatEvent = { type: 'end', reason: 'stop' };
const text = (t: string): AiChatEvent => ({ type: 'text', delta: t });
const usage = (input: number, output: number): AiChatEvent => ({ type: 'usage', input, output });
const caps = (over: Record<string, unknown> = {}) => ({ tools: true, parallelTools: true, streaming: true, images: false, files: false, reasoning: false, structuredOutput: false, promptCaching: false, contextWindow: 100000, maxOutput: 4000, ...over });
const ann = { userId: 'ann-id', userName: 'ann', permissions: ['ai:use'] };
const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
const plain = { models: [{ id: 'test-model', capabilities: caps(), listed: 'manual' }] };
const rows = async (s: Awaited<ReturnType<typeof apiServer>>) => s.store.usage.byDayModel('ann-id', '2000-01-01', '2100-01-01');

describe('AiService.complete', () => {
    it('returns the text and the usage, writes a usage row with the caller\'s purpose and the caller\'s user', async () => {
        const s = await apiServer({ script: [[text('Hel'), text('lo'), usage(10, 4), END_STOP]] });
        await s.service.refresh();
        const out = await s.service.complete({ purpose: 'tasks.summary', system: 'Be brief', prompt: 'Say hello' }, ann);
        expect(out.text).toBe('Hello');
        expect(out.usage).toEqual({ input: 10, output: 4, cacheRead: 0, cacheWrite: 0 });
        const request = s.provider.requests[0] as AiChatRequest;
        expect(request.system).toBe('Be brief');
        expect(request.tools).toEqual([]);
        expect(request.messages).toEqual([{ role: 'user', parts: [{ kind: 'text', text: 'Say hello' }] }]);
        const row = (await s.store.usage.byDayModel('ann-id', '2000-01-01', '2100-01-01'))[0];
        expect(row).toMatchObject({ input: 10, output: 4, model: 'test-model' });
        expect(s.usageRows().filter((r) => r.purpose === 'tasks.summary' && r.userId === 'ann-id')).toHaveLength(1);
    });

    it('counts against the caller\'s budget: the call after the day\'s tokens are used is refused 429 budget_user', async () => {
        const s = await apiServer({ config: { dailyTokensPerUser: 100 }, script: [[text('a'), usage(80, 30), END_STOP], [text('b'), END_STOP]] });
        await s.service.complete({ purpose: 'p', prompt: 'one' }, ann);
        const refused = await s.service.complete({ purpose: 'p', prompt: 'two' }, ann).then(() => undefined, (e) => e as AiError);
        expect(refused).toBeInstanceOf(AiError);
        expect(refused).toMatchObject({ code: 'budget_user', status: 429 });
        expect(s.provider.requests).toHaveLength(1);
        // another person is not blocked by it
        await expect(s.service.complete({ purpose: 'p', prompt: 'three' }, { ...ann, userId: 'dan-id', userName: 'dan' })).resolves.toMatchObject({ text: 'b' });
    });

    it('with a schema on a model without structuredOutput an invalid first answer causes exactly one repair call', async () => {
        const s = await apiServer({ script: [[text('here you go: nope'), END_STOP], [text('{"n": 7}'), END_STOP]], config: plain });
        const out = await s.service.complete({ purpose: 'p', prompt: 'give n', schema }, ann);
        expect(out.structured).toEqual({ n: 7 });
        expect(s.provider.requests).toHaveLength(2);
        const first = s.provider.requests[0] as AiChatRequest;
        expect(first.system).toContain('"required"');
        expect(first.responseSchema).toBeUndefined();
        const repair = s.provider.requests[1] as AiChatRequest;
        expect(JSON.stringify(repair.messages)).toContain('nope');
    });

    it('a valid first answer is one call; a repair that is still invalid is an error, not a third call', async () => {
        const good = await apiServer({ script: [[text('{"n": 1}'), END_STOP]], config: plain });
        expect((await good.service.complete({ purpose: 'p', prompt: 'x', schema }, ann)).structured).toEqual({ n: 1 });
        expect(good.provider.requests).toHaveLength(1);
        await stopServers();
        const bad = await apiServer({ script: [[text('{"n": "a"}'), END_STOP], [text('{"n": "b"}'), END_STOP], [text('{"n": 3}'), END_STOP]], config: plain });
        const failure = await bad.service.complete({ purpose: 'p', prompt: 'x', schema }, ann).then(() => undefined, (e) => e as AiError);
        expect(failure).toMatchObject({ code: 'invalid_output' });
        expect(bad.provider.requests).toHaveLength(2);
    });

    it('with structuredOutput the schema goes to the provider and there is no repair', async () => {
        const s = await apiServer({ script: [[text('{"n": 2}'), END_STOP]], config: { models: [{ id: 'test-model', capabilities: caps({ structuredOutput: true }), listed: 'manual' }] } });
        const out = await s.service.complete({ purpose: 'p', prompt: 'x', schema }, ann);
        expect(out.structured).toEqual({ n: 2 });
        expect((s.provider.requests[0] as AiChatRequest).responseSchema).toEqual(schema);
    });

    it('a request that needs images on a model without them throws AiCapabilityError naming images, before any call', async () => {
        const s = await apiServer({ config: { models: [{ id: 'test-model', capabilities: caps(), listed: 'manual' }] } });
        const failure = await s.service
            .complete({ purpose: 'p', prompt: [{ role: 'user', parts: [{ kind: 'image', mediaType: 'image/png', data: 'AAAA' }] }] }, ann)
            .then(() => undefined, (e) => e as AiCapabilityError);
        expect(failure).toBeInstanceOf(AiCapabilityError);
        expect(failure!.capability).toBe('images');
        expect(failure!.message).toContain('images');
        expect(s.provider.requests).toHaveLength(0);
    });

    it('model small uses the small model setting, else the assistant model', async () => {
        const s = await apiServer({ config: { smallModel: 'tiny' }, script: [[text('a'), END_STOP], [text('b'), END_STOP]] });
        await s.service.complete({ purpose: 'p', prompt: 'x', model: 'small' }, ann);
        await s.service.complete({ purpose: 'p', prompt: 'x', model: 'assistant' }, ann);
        expect((s.provider.requests as AiChatRequest[]).map((r) => r.model)).toEqual(['tiny', 'test-model']);
    });
});

describe('AiService.capabilities', () => {
    it('is the capabilities of the model of the settings once configured, and undefined when the plugin is not configured', async () => {
        const s = await apiServer({ config: { models: [{ id: 'test-model', capabilities: caps({ images: true }), listed: 'manual' }] } });
        expect(s.service.capabilities()).toMatchObject({ images: true, tools: true });
        expect(s.service.capabilities('assistant')).toMatchObject({ images: true });
        await stopServers();
        const none = await apiServer({ config: { model: '' } });
        expect(none.service.capabilities()).toBeUndefined();
        await expect(none.service.complete({ purpose: 'p', prompt: 'x' }, ann)).rejects.toMatchObject({ code: 'not_configured' });
    });
});
